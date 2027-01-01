/** The background of the page as #rrggbb, for what native draws next to it. The
 *  CSS variable is an RGB triplet. */
export function pageColor(): string | null {
  const rgb = getComputedStyle(document.documentElement).getPropertyValue("--background-total-theme").trim();
  if (!rgb) return null;
  return `#${rgb.split(",").map((part) => parseInt(part.trim()).toString(16).padStart(2, "0")).join("")}`;
}
