/** The Readler mark: a bookmark ribbon in the app's orange, beside the name. */
export function Logo({ large = false }: { large?: boolean }) {
  return (
    <h1 className={large ? "brand large" : "brand"}>
      <svg className="brand-ribbon" viewBox="0 0 24 42" aria-hidden="true">
        <path d="M0 0h24v42l-12-9-12 9z" />
      </svg>
      <span>Readler</span>
    </h1>
  );
}
