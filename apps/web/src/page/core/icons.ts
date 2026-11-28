/** Stroked icon paths on a 20×20 grid, drawn with `icon()` from the renderer. */
export const ICON = {
  copy: "M8 4.5h6.5A1.5 1.5 0 0 1 16 6v8.5a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 14.5V6A1.5 1.5 0 0 1 8 4.5ZM4 12.5V4a1.5 1.5 0 0 1 1.5-1.5H12",
  check: "m4.5 10.5 3.5 3.5 7.5-8",
  speaker: "M4 8v4h3l4 3.5v-11L7 8ZM13.5 7.5a3.5 3.5 0 0 1 0 5M15.5 5.5a6.3 6.3 0 0 1 0 9",
  stop: "M6.5 6.5h7v7h-7z",
  edit: "M13.2 3.8a1.5 1.5 0 0 1 2.1 2.1L7 14.2 4 15l.8-3z",
  trash: "M4.5 6h11M8 6V4.5h4V6m-6 0 .7 9.5h6.6L14 6",
  close: "m5.5 5.5 9 9m0-9-9 9",
  eye: "M2.5 10s2.7-5 7.5-5 7.5 5 7.5 5-2.7 5-7.5 5-7.5-5-7.5-5ZM10 12.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z",
  mic: "M10 3.4a2.1 2.1 0 0 1 2.1 2.1v3.8a2.1 2.1 0 0 1-4.2 0V5.5A2.1 2.1 0 0 1 10 3.4ZM5.7 9.1a4.3 4.3 0 0 0 8.6 0M10 13.4V16",
  spark: "M10 3v3m0 8v3M3 10h3m8 0h3M5.5 5.5l2 2m5 5 2 2m0-9-2 2m-5 5-2 2",
  offline: "M3 3l14 14M8.5 5.3A9 9 0 0 1 17 8M3 8a9 9 0 0 1 2.2-1.6M6 11a5 5 0 0 1 5-1.2M10 15h.01",
  download: "M10 3.5v9m-4-4 4 4 4-4M4 15.5h12",
  wand: "M4 16 14.5 5.5M12.5 5.5l2 2M6 3.5V6M4.75 4.75h2.5M15.5 12v2.5m-1.25-1.25h2.5M10 2.8v1.4",
} as const;

const BRAND_SVG_PATHS: Array<[string, Record<string, string>]> = [
  ["path", { d: "M10 2.6 16.4 6.3v7.4L10 17.4 3.6 13.7V6.3z" }],
  ["path", { d: "m7 8.2 3-1.7 3 1.7v3.6l-3 1.7-3-1.7z" }],
  ["circle", { cx: "10", cy: "10", r: "1.15" }],
];

/** The mark on every assistant turn, built node by node like everything else. */
export function brandSvg(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attributes] of BRAND_SVG_PATHS) {
    const shape = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
    svg.appendChild(shape);
  }
  return svg;
}
