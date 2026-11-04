// The broadcast's minimap panel: polls /api/public/minimap every 5 s and
// draws a north-up SVG in the `minimap` slot (the trail, Bob's heading
// arrow, home or an arrow toward it on the rim). The server sends only small
// relative integers (src/dashboard/public-minimap.ts); this file clamps them
// again and never draws a number, label or scale. Colours are the page's
// tokens (broadcast.css) as presentation attributes, since the CSP allows no
// inline style.
//
// Under the trail lies the picture of home from above
// (src/dashboard/public-home-view.ts), pinned on home's cell at the map's own
// scale and clipped to the disc, so near home the map shows the base and the
// patch slides off the rim as Bob walks away. It is asked for once a minute
// and loaded behind the one showing, then crossfaded.
const SVG = "http://www.w3.org/2000/svg";
const POLL_MS = 5000, DEADLINE_MS = 4000, PICTURE_MS = 60_000, PICTURE_RETRY_MS = 10_000;
/** The home picture's width in map cells: 39 blocks (HOME_VIEW_SIZE) at 4 blocks a cell (MINIMAP_CELL_BLOCKS). */
export const HOME_PICTURE_CELLS = 39 / 4;
const COLORS = { disc: "#12181d", rim: "#3b4954", north: "#a3b2be", trail: "#2ee6f0", bob: "#e6edf2", bobEdge: "#1d252c", home: "#3ccf7e" };
const MAX_RADIUS = 16, BEARINGS = 16;

const int = (value, limit) => Number.isInteger(value) && Math.abs(value) <= limit ? value : null;
const cell = (value, radius) => {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [x, z] = [int(value[0], radius), int(value[1], radius)];
  return x === null || z === null || x * x + z * z > radius * radius ? null : [x, z];
};

/**
 * What to draw, in cell units around Bob at (0, 0), +x east and +y south; or
 * null for anything malformed. Rotations are degrees clockwise from north.
 */
export function minimapShapes(data) {
  if (data === null || typeof data !== "object") return null;
  const radius = int(data.radius, MAX_RADIUS);
  const heading = int(data.heading, BEARINGS - 1);
  if (radius === null || radius < 1 || heading === null || heading < 0 || !Array.isArray(data.trail)) return null;
  const trail = data.trail.slice(-64).map((point) => cell(point, radius)).filter((point) => point !== null);
  let home = null;
  if (data.home && typeof data.home === "object") {
    const at = cell(data.home.at, radius);
    const bearing = int(data.home.bearing, BEARINGS - 1);
    if (at !== null) home = { x: at[0], y: at[1] };
    else if (bearing !== null && bearing >= 0) home = { rim: bearing * (360 / BEARINGS) };
  }
  return { radius, heading: heading * (360 / BEARINGS), trail: trail.length > 1 ? trail.map(([x, y]) => `${x},${y}`).join(" ") : null, home };
}

function node(tag, attributes, parent) {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  parent?.appendChild(element);
  return element;
}
// A house: a roof over a square, about two cells across, so it survives 480p.
const HOUSE = "M0,-2.1 L2.1,-0.3 L1.4,-0.3 L1.4,1.7 L-1.4,1.7 L-1.4,-0.3 L-2.1,-0.3 Z";
// Bob: an arrowhead pointing north before rotation.
const ARROW = "M0,-3 L2.2,2.2 L0,1 L-2.2,2.2 Z";

/** Builds the panel inside `slot` and keeps it current; the slot is hidden while there is nothing to show. */
export function mountMinimap(slot) {
  if (!slot) return;
  slot.hidden = true;
  const heading = document.createElement("h2");
  heading.textContent = "Map";
  const svg = node("svg", { width: "100%", height: 140, preserveAspectRatio: "xMidYMid meet", "aria-hidden": "true" });
  slot.replaceChildren(heading, svg);
  // Kept across redraws so the picture never reloads when Bob moves: the
  // disc, the clipped picture of home, then the drawn layer on top.
  const clip = node("circle", { r: 1 }, node("clipPath", { id: "minimap-disc" }, node("defs", {}, svg)));
  const disc = node("circle", { r: 1, fill: COLORS.disc }, svg);
  const terrain = node("g", { "clip-path": "url(#minimap-disc)" }, svg);
  const patch = node("g", { visibility: "hidden" }, terrain);
  const half = HOME_PICTURE_CELLS / 2;
  const pictures = [0, 1].map(() => node("image", { x: -half, y: -half, width: HOME_PICTURE_CELLS, height: HOME_PICTURE_CELLS, preserveAspectRatio: "none" }, patch));
  const overlay = node("g", {}, svg);
  let drawn = null;

  function draw(shapes) {
    const extent = shapes.radius + 2;
    svg.setAttribute("viewBox", `${-extent} ${-extent} ${extent * 2} ${extent * 2}`);
    const rim = shapes.radius + 0.5;
    clip.setAttribute("r", String(rim));
    disc.setAttribute("r", String(rim));
    const at = shapes.home !== null && !("rim" in shapes.home) ? shapes.home : null;
    patch.setAttribute("visibility", at === null ? "hidden" : "visible");
    if (at !== null) patch.setAttribute("transform", `translate(${at.x},${at.y})`);
    overlay.replaceChildren();
    node("circle", { r: rim, fill: "none", stroke: COLORS.rim, "stroke-width": 0.4 }, overlay);
    // North marker: a small notch at the top of the rim.
    node("path", { d: `M0,${-rim - 1.2} L0.9,${-rim + 0.4} L-0.9,${-rim + 0.4} Z`, fill: COLORS.north }, overlay);
    if (shapes.trail !== null) {
      node("polyline", { points: shapes.trail, fill: "none", stroke: COLORS.trail, "stroke-width": 0.9, "stroke-opacity": 0.8, "stroke-linecap": "round", "stroke-linejoin": "round" }, overlay);
    }
    if (shapes.home !== null && "rim" in shapes.home) {
      // Home is out of range: a house just inside the rim and a pointer on it, toward home.
      const group = node("g", { transform: `rotate(${shapes.home.rim})` }, overlay);
      node("path", { d: `M0,${-rim - 1.4} L1.3,${-rim + 0.6} L-1.3,${-rim + 0.6} Z`, fill: COLORS.home }, group);
      node("path", { d: HOUSE, fill: COLORS.home, transform: `translate(0,${-rim + 3.4}) rotate(${-shapes.home.rim})` }, group);
    } else if (at !== null) {
      // On the picture the house needs an edge to stand off grass.
      node("path", { d: HOUSE, fill: COLORS.home, stroke: COLORS.bobEdge, "stroke-width": 0.35, "stroke-linejoin": "round", transform: `translate(${at.x},${at.y})` }, overlay);
    }
    node("path", { d: ARROW, fill: COLORS.bob, stroke: COLORS.bobEdge, "stroke-width": 0.35, "stroke-linejoin": "round", transform: `rotate(${shapes.heading})` }, overlay);
  }

  // The picture: a 503 means there is none (yet, or any more); the map goes on without it.
  let front = 0, pictureTimer = null, version = 0;
  function nextPicture(ms) { clearTimeout(pictureTimer); pictureTimer = setTimeout(loadPicture, ms); }
  function loadPicture() {
    if (document.hidden) { nextPicture(PICTURE_MS); return; }
    const back = pictures[1 - front];
    back.onload = () => {
      back.classList.add("on");
      pictures[front].classList.remove("on");
      front = 1 - front;
      nextPicture(PICTURE_MS);
    };
    back.onerror = () => {
      pictures.forEach((picture) => picture.classList.remove("on"));
      nextPicture(PICTURE_RETRY_MS);
    };
    back.setAttribute("href", `/api/public/home.png?v=${++version}`);
  }
  loadPicture();

  let busy = false;
  async function poll() {
    if (busy || document.hidden) return;
    busy = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
    try {
      const response = await fetch("/api/public/minimap", { cache: "no-store", signal: controller.signal });
      const shapes = response.ok ? minimapShapes(await response.json()) : null;
      if (shapes === null) { slot.hidden = true; drawn = null; return; }
      const signature = JSON.stringify(shapes);
      if (signature !== drawn) { draw(shapes); drawn = signature; }
      slot.hidden = false;
    } catch {
      slot.hidden = true; drawn = null;
    } finally {
      clearTimeout(timer); busy = false;
    }
  }
  void poll();
  setInterval(() => void poll(), POLL_MS);
}
