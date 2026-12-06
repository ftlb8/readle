// Reopens the app where it was closed: the article that was open, at the exact
// place on the page. Kept on this device only (localStorage).
//
// The saved place is the reader's current position, not how far they have ever
// got (read_progress), so scrolling back up to reread something is respected.

const KEY = "readle.lastOpen";

type LastOpen = { id: string; at: number }; // at: scroll position as a share of the page height

function load(): LastOpen | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return saved && typeof saved.id === "string" ? { id: saved.id, at: Number(saved.at) || 0 } : null;
  } catch {
    return null;
  }
}

function save(value: LastOpen | null) {
  try {
    if (value) localStorage.setItem(KEY, JSON.stringify(value));
    else localStorage.removeItem(KEY);
  } catch {
    // storage unavailable: the app simply opens on the list
  }
}

/** Called once at launch: if the app was closed on an article, open it again. */
export function reopenLastArticle() {
  const opened = window.location.hash.startsWith("#/") ? window.location.hash.slice(1) : "/";
  // Opened from the share sheet or on a specific page: leave it alone.
  if (opened !== "/" || window.location.search) return;
  const last = load();
  if (!last) return;
  // The list goes underneath, so the back button still returns to it.
  window.history.replaceState(null, "", window.location.pathname + "#/");
  window.history.pushState(null, "", window.location.pathname + `#/item/${last.id}`);
}

/** Remembers which article is open, or that none is. */
export function rememberOpen(id: string | null) {
  if (!id) return save(null);
  if (load()?.id !== id) save({ id, at: 0 });
}

/** Remembers the reader's place in the open article. */
export function rememberPlace(id: string, at: number) {
  save({ id, at: Math.max(0, Math.min(1, at)) });
}

/** The saved place in this article, if it is the one the app was closed on. */
export function savedPlace(id: string): number | null {
  const last = load();
  return last?.id === id && last.at > 0 ? last.at : null;
}
