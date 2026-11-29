// How article text looks on this device: its size and typeface.
// Kept in the browser, so each phone or computer has its own setting.

export const SIZES = [1, 1.09, 1.1875, 1.3, 1.42, 1.56, 1.72]; // rem
export const DEFAULT_SIZE = 2;
export type ReadFont = "serif" | "sans";

export interface TextPrefs {
  size: number; // index into SIZES
  font: ReadFont;
}

export function loadTextPrefs(): TextPrefs {
  let size = DEFAULT_SIZE;
  let font: ReadFont = "serif";
  try {
    const stored = localStorage.getItem("readle.text.size");
    const n = stored === null ? NaN : Number(stored);
    if (Number.isInteger(n) && n >= 0 && n < SIZES.length) size = n;
    if (localStorage.getItem("readle.text.font") === "sans") font = "sans";
  } catch {
    // storage unavailable: use the defaults
  }
  return { size, font };
}

export function applyTextPrefs(prefs: TextPrefs) {
  const root = document.documentElement.style;
  root.setProperty("--read-size", `${SIZES[prefs.size]}rem`);
  root.setProperty("--read-font", prefs.font === "sans" ? "var(--sans)" : "var(--serif)");
}

export function saveTextPrefs(prefs: TextPrefs) {
  applyTextPrefs(prefs);
  try {
    localStorage.setItem("readle.text.size", String(prefs.size));
    localStorage.setItem("readle.text.font", prefs.font);
  } catch {
    // storage unavailable: the choice lasts until the page is closed
  }
}
