-- On-time schedule for the curation jobs.
--
-- GitHub starts scheduled workflows late when it is busy (8-9 hours late on
-- Saturdays in November and December 2026) and sometimes skips them. Supabase's
-- scheduler now starts them on time through GitHub's "run workflow" API:
--   * Collect candidates: every day at 08:23 UTC (05:23 in Brasília)
--   * Weekly picks: Saturdays at 09:30 UTC (06:30 in Brasília), published
-- GitHub's own schedules stay as a backup. A second weekly run stops by itself
-- when this week's picks are already published (curation_last_published).
--
-- Needs a GitHub fine-grained token for ftlb8/readle with "Actions: Read and
-- write", stored in the vault under the name 'github_dispatch_token':
--   select vault.create_secret('<token>', 'github_dispatch_token');
-- Without it the jobs log a warning and GitHub's schedules carry on alone.

create extension if not exists pg_cron;
create extension if not exists pg_net;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

/** Starts a workflow of ftlb8/readle on main. Returns the pg_net request id. */
create or replace function private.dispatch_workflow(p_workflow text, p_inputs jsonb default '{}'::jsonb)
returns bigint
language plpgsql
security definer
set search_path to ''
as $$
declare
  token text;
begin
  select decrypted_secret into token from vault.decrypted_secrets where name = 'github_dispatch_token';
  if token is null then
    raise warning 'github_dispatch_token is not in the vault: % was not started', p_workflow;
    return null;
  end if;
  return net.http_post(
    url := 'https://api.github.com/repos/ftlb8/readle/actions/workflows/' || p_workflow || '/dispatches',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || token,
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'readle-scheduler'),
    body := jsonb_build_object('ref', 'main', 'inputs', p_inputs)
  );
end;
$$;
revoke all on function private.dispatch_workflow(text, jsonb) from public, anon, authenticated;

/** The most recent published week, for the weekly job to avoid running twice. */
create or replace function public.curation_last_published(p_token text)
returns date
language plpgsql
security definer
set search_path to ''
as $$
begin
  perform public.curation_check_token(p_token);
  return (select max(week) from public.picks where published);
end;
$$;
revoke all on function public.curation_last_published(text) from public;
grant execute on function public.curation_last_published(text) to anon, authenticated;

select cron.schedule('readle-collect', '23 8 * * *', $$select private.dispatch_workflow('collect.yml')$$);
select cron.schedule('readle-weekly-picks', '30 9 * * 6', $$select private.dispatch_workflow('judge.yml', '{"publish": "true"}'::jsonb)$$);
