// Marks drawn straight onto the user's screen: loops, underlines, marker highlights, arrows, labels, taps, sticky notes.

import { color, drawIn, INK, MARKER, nextSeed, roughFor, sleep, svgEl } from "./sketch.js";

const str = (v) => (v == null ? "" : String(v)).slice(0, 120);

class SvgMark {
  constructor(stage) {
    this.stage = stage;
    this.g = svgEl("g", { class: "mark" }, stage.marksSvg);
  }
  draw(duration) {
    const pen = this.stage.pen;
    return drawIn(this.g, { duration, pen, toScreen: (x, y) => ({ x, y }) });
  }
  remove() {
    this.g.style.transition = "opacity 300ms";
    this.g.style.opacity = "0";
    setTimeout(() => this.g.remove(), 320);
  }
}

class HtmlMark {
  constructor(el, svgMark) {
    this.el = el;
    this.svgMark = svgMark;
  }
  remove() {
    this.el.classList.add("out");
    setTimeout(() => this.el.remove(), 320);
    this.svgMark?.remove();
  }
}

export async function circle(stage, op) {
  const [x0, y0, x1, y1] = stage.markBox(op.box);
  const m = new SvgMark(stage);
  const rc = roughFor(stage.marksSvg);
  // The loop hugs its box: a little room past the ends of the long side, and enough across to clear the corners. A tall
  // column or a long line of text gets a slim loop instead of one that runs far past its ends into whatever is next.
  const bw = Math.max(30, x1 - x0);
  const bh = Math.max(20, y1 - y0);
  const long = Math.max(bw, bh);
  const short = Math.min(bw, bh);
  const along = long * 1.1 + 14;
  const k = Math.min(0.92, long / along); // where the box's corners sit along the ellipse's long axis
  const across = Math.min(short / Math.sqrt(1 - k * k), short * 1.9 + 24);
  const [w, h] = bw >= bh ? [along, across] : [across, along];
  m.g.appendChild(rc.ellipse((x0 + x1) / 2, (y0 + y1) / 2, w, h, { stroke: MARKER, strokeWidth: 3, roughness: 1.4, bowing: 1.5, seed: nextSeed() }));
  await stage.pen.moveTo((x0 + x1) / 2 + w / 2, (y0 + y1) / 2);
  await m.draw(650);
  return m;
}

export async function underline(stage, op) {
  const [x0, , x1, y1] = stage.markBox(op.box);
  const m = new SvgMark(stage);
  const rc = roughFor(stage.marksSvg);
  m.g.appendChild(rc.curve([[x0 - 4, y1 + 4], [(x0 + x1) / 2, y1 + 7], [x1 + 6, y1 + 3]], { stroke: MARKER, strokeWidth: 3, roughness: 1, seed: nextSeed() }));
  await stage.pen.moveTo(x0 - 4, y1 + 4);
  await m.draw(450);
  return m;
}

export async function highlight(stage, op) {
  const [x0, y0, x1, y1] = stage.markBox(op.box);
  const el = document.createElement("div");
  el.className = "highlight";
  Object.assign(el.style, { left: `${x0 - 3}px`, top: `${y0 - 2}px`, width: `${x1 - x0 + 6}px`, height: `${Math.max(8, y1 - y0 + 4)}px` });
  stage.layer.appendChild(el);
  await stage.pen.moveTo(x0, (y0 + y1) / 2);
  el.classList.add("in");
  await stage.pen.moveTo(x1, (y0 + y1) / 2, 420);
  return new HtmlMark(el);
}

function arrowHead(rc, g, [fx, fy], [tx, ty], opts) {
  const a = Math.atan2(ty - fy, tx - fx);
  const len = 16;
  for (const da of [-0.45, 0.45]) {
    g.appendChild(rc.line(tx, ty, tx - len * Math.cos(a + da), ty - len * Math.sin(a + da), opts));
  }
}

export async function arrow(stage, op) {
  const from = stage.point(op.from, [600, 500]);
  const to = stage.markPoint(op.to, [500, 500]);
  const m = new SvgMark(stage);
  const rc = roughFor(stage.marksSvg);
  const stroke = op.color ? color(op.color).stroke : INK;
  const opts = { stroke, strokeWidth: 2.3, roughness: 0.85, seed: nextSeed(), ...(op.dashed ? { strokeLineDash: [8, 6] } : {}) };
  // A gentle bow reads as hand-drawn; straight lines look mechanical.
  const mx = (from[0] + to[0]) / 2;
  const my = (from[1] + to[1]) / 2;
  const nx = -(to[1] - from[1]) * 0.11;
  const ny = (to[0] - from[0]) * 0.11;
  m.g.appendChild(rc.curve([from, [mx + nx, my + ny], to], opts));
  arrowHead(rc, m.g, [mx + nx, my + ny], to, { ...opts, strokeLineDash: undefined });
  let label;
  if (op.text) {
    label = document.createElement("div");
    label.className = "mark-label";
    label.textContent = str(op.text);
    if (op.color) {
      const c = color(op.color);
      Object.assign(label.style, { background: c.fill, borderColor: c.stroke, color: c.ink });
    }
    stage.layer.appendChild(label);
    const r = label.getBoundingClientRect();
    const left = from[0] < to[0] ? from[0] - r.width - 8 : from[0] + 8;
    const [lx, ly] = placeTag(stage, left, from[1] - r.height / 2, r.width, r.height, label);
    label.style.left = `${lx}px`;
    label.style.top = `${ly}px`;
  }
  await stage.pen.moveTo(from[0], from[1]);
  label?.classList.add("in");
  await m.draw(550);
  return label ? new HtmlMark(label, m) : m;
}

/** Finds a non-overlapping spot near (x, y) for a tag/label, staying clear of other tags, cards, notes and 3D scenes. */
function placeTag(stage, prefX, prefY, w, h, selfEl) {
  const blockers = [...stage.layer.querySelectorAll(".card, .scene3d, .note, .screen-tag, .mark-label, .badge-tag")]
    .filter((el) => el !== selfEl)
    .map((el) => el.getBoundingClientRect());
  const clamp = (x, y) => [Math.max(8, Math.min(window.innerWidth - w - 8, x)), Math.max(8, Math.min(window.innerHeight - h - 110, y))];
  const fits = (x, y) => !blockers.some((b) => x < b.right + 6 && x + w > b.left - 6 && y < b.bottom + 6 && y + h > b.top - 6);
  const start = clamp(prefX, prefY);
  if (fits(...start)) return start;
  for (let step = 1; step <= 8; step++) {
    const dy = step * (h + 8);
    for (const [dx, ddy] of [[0, dy], [0, -dy], [-step * 28, 0], [step * 28, 0], [-step * 24, dy], [step * 24, -dy]]) {
      const p = clamp(prefX + dx, prefY + ddy);
      if (fits(...p)) return p;
    }
  }
  return start;
}

export async function label(stage, op) {
  const at = stage.markPoint(op.at, [500, 500]);
  const c = color(op.color || "blue");
  const el = document.createElement("div");
  el.className = "tag screen-tag";
  el.textContent = str(op.text);
  Object.assign(el.style, { background: c.fill, borderColor: c.stroke, color: c.ink });
  stage.layer.appendChild(el);
  const r = el.getBoundingClientRect();
  const prefSide = ["left", "right", "top", "bottom"].includes(op.side) ? op.side : at[0] > window.innerWidth * 0.6 ? "left" : "right";
  const gap = 58;
  const posFor = (s) => [
    s === "left" ? at[0] - gap - r.width : s === "right" ? at[0] + gap : at[0] - r.width / 2,
    s === "top" ? at[1] - gap - r.height : s === "bottom" ? at[1] + gap : at[1] - r.height / 2 - 14,
  ];
  const [px, py] = posFor(prefSide);
  const [x, y] = placeTag(stage, px, py, r.width, r.height, el);
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  // Leader from the nearest edge of the tag to the point.
  const ex = Math.max(x, Math.min(x + r.width, at[0]));
  const ey = Math.max(y, Math.min(y + r.height, at[1]));
  const m = new SvgMark(stage);
  const rc = roughFor(stage.marksSvg);
  m.g.appendChild(rc.line(ex, ey, at[0], at[1], { stroke: c.stroke || INK, strokeWidth: 1.6, roughness: 0.45, seed: nextSeed() }));
  m.g.appendChild(rc.circle(at[0], at[1], 7, { stroke: c.stroke || INK, fill: c.stroke || INK, fillStyle: "solid", roughness: 0.3, seed: nextSeed() }));
  await stage.pen.moveTo(at[0], at[1]);
  await m.draw(280);
  el.classList.add("in");
  await sleep(220);
  return new HtmlMark(el, m);
}

/** Hand-drawn rectangle frame around a section (code block, formula, UI panel), with an optional top-left tab label. */
export async function box(stage, op) {
  const [x0, y0, x1, y1] = stage.markBox(op.box);
  const c = color(op.color || "blue");
  const m = new SvgMark(stage);
  const rc = roughFor(stage.marksSvg);
  const pad = 6;
  const w = Math.max(24, x1 - x0 + pad * 2);
  const h = Math.max(18, y1 - y0 + pad * 2);
  m.g.appendChild(rc.rectangle(x0 - pad, y0 - pad, w, h, { stroke: c.stroke, strokeWidth: 2.6, roughness: 1.1, bowing: 1.0, seed: nextSeed() }));
  let tab = null;
  if (op.text) {
    tab = document.createElement("div");
    tab.className = "tag screen-tag";
    tab.textContent = str(op.text);
    Object.assign(tab.style, { background: c.fill, borderColor: c.stroke, color: c.ink });
    stage.layer.appendChild(tab);
    const r = tab.getBoundingClientRect();
    const [tx, ty] = placeTag(stage, x0 - pad, y0 - pad - r.height - 6, r.width, r.height, tab);
    tab.style.left = `${tx}px`;
    tab.style.top = `${ty}px`;
  }
  await stage.pen.moveTo(x0 - pad, y0 - pad);
  await m.draw(560);
  tab?.classList.add("in");
  return tab ? new HtmlMark(tab, m) : m;
}

/** Hand-drawn curly brace beside a vertical group of lines or items, with an optional label. */
export async function bracket(stage, op) {
  const [x0, y0, x1, y1] = stage.markBox(op.box);
  const c = color(op.color || "purple");
  const side = op.side === "left" ? "left" : "right";
  const dir = side === "right" ? 1 : -1;
  const bx = side === "right" ? x1 + 8 : x0 - 8;
  const midY = (y0 + y1) / 2;
  const w = 14 * dir;
  const m = new SvgMark(stage);
  const rc = roughFor(stage.marksSvg);
  const d = `M ${bx} ${y0} Q ${bx + w * 0.7} ${y0} ${bx + w * 0.6} ${(y0 + midY) / 2} T ${bx + w} ${midY} Q ${bx + w * 0.6} ${(midY + y1) / 2} ${bx + w * 0.6} ${(midY + y1) / 2} T ${bx} ${y1}`;
  m.g.appendChild(rc.path(d, { stroke: c.stroke, strokeWidth: 2.4, roughness: 0.7, seed: nextSeed() }));
  let tag = null;
  if (op.text) {
    tag = document.createElement("div");
    tag.className = "tag screen-tag";
    tag.textContent = str(op.text);
    Object.assign(tag.style, { background: c.fill, borderColor: c.stroke, color: c.ink });
    stage.layer.appendChild(tag);
    const r = tag.getBoundingClientRect();
    const prefX = side === "right" ? bx + Math.abs(w) + 10 : bx - Math.abs(w) - r.width - 10;
    const [tx, ty] = placeTag(stage, prefX, midY - r.height / 2, r.width, r.height, tag);
    tag.style.left = `${tx}px`;
    tag.style.top = `${ty}px`;
  }
  await stage.pen.moveTo(bx, y0);
  await m.draw(460);
  tag?.classList.add("in");
  return tag ? new HtmlMark(tag, m) : m;
}

/** Numbered circular callout badge (1, 2, 3...) that pairs with numbered steps on a card. */
export async function badge(stage, op) {
  const at = stage.markPoint(op.at, [500, 500]);
  const c = color(op.color || "yellow");
  const el = document.createElement("div");
  el.className = "badge-tag";
  const numEl = document.createElement("span");
  numEl.className = "badge-num";
  numEl.textContent = str(op.step ?? op.num ?? "1").slice(0, 3);
  Object.assign(numEl.style, { background: c.fill, borderColor: c.stroke, color: c.ink });
  el.appendChild(numEl);
  if (op.text) {
    const lbl = document.createElement("span");
    lbl.className = "badge-text";
    lbl.textContent = str(op.text);
    Object.assign(lbl.style, { background: c.fill, borderColor: c.stroke, color: c.ink });
    el.appendChild(lbl);
  }
  stage.layer.appendChild(el);
  const r = el.getBoundingClientRect();
  const [x, y] = placeTag(stage, at[0] - 14, at[1] - 14, r.width, r.height, el);
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  await stage.pen.moveTo(at[0], at[1], 200);
  el.classList.add("in");
  await sleep(180);
  return new HtmlMark(el);
}

/** Gently dims the rest of the screen with a soft illuminated cutout around one region. */
export async function spotlight(stage, op) {
  // Replace any previous spotlight so they never stack.
  for (const old of [...stage.layer.querySelectorAll(".spotlight")]) old.remove();
  const [x0, y0, x1, y1] = stage.markBox(op.box);
  const pad = 12;
  const rx = Math.max(0, x0 - pad);
  const ry = Math.max(0, y0 - pad);
  const rw = Math.max(30, x1 - x0 + pad * 2);
  const rh = Math.max(24, y1 - y0 + pad * 2);
  const W = window.innerWidth;
  const H = window.innerHeight;
  const maskId = `spot-${nextSeed()}`;
  const svg = svgEl("svg", { class: "spotlight", viewBox: `0 0 ${W} ${H}`, width: W, height: H });
  const defs = svgEl("defs", {}, svg);
  const mask = svgEl("mask", { id: maskId }, defs);
  svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "white" }, mask);
  svgEl("rect", { x: rx, y: ry, width: rw, height: rh, rx: 12, ry: 12, fill: "black" }, mask);
  svgEl("rect", { x: 0, y: 0, width: W, height: H, fill: "rgba(14,16,22,0.42)", mask: `url(#${maskId})` }, svg);
  svgEl("rect", { x: rx, y: ry, width: rw, height: rh, rx: 12, ry: 12, fill: "none", stroke: "rgba(255,210,63,0.85)", "stroke-width": 2.5 }, svg);
  stage.layer.prepend(svg);
  requestAnimationFrame(() => svg.classList.add("in"));
  await sleep(220);
  return new HtmlMark(svg);
}

export async function point(stage, op) {
  const at = stage.markPoint(op.at, [500, 500]);
  await stage.pen.moveTo(at[0], at[1]);
  const ripple = document.createElement("div");
  ripple.className = "ripple";
  ripple.style.left = `${at[0]}px`;
  ripple.style.top = `${at[1]}px`;
  stage.layer.appendChild(ripple);
  setTimeout(() => ripple.remove(), 1200);
  await stage.pen.tap();
  return null;
}

/** A spot near (x, y) for a w×h note that does not cover a card or a 3D scene, and stays on screen. */
function clearSpot(stage, x, y, w, h) {
  const blockers = [...stage.layer.querySelectorAll(".card, .scene3d")].map((el) => el.getBoundingClientRect());
  const fits = (px, py) => !blockers.some((b) => px < b.right + 10 && px + w > b.left - 10 && py < b.bottom + 10 && py + h > b.top - 10);
  const clamp = (px, py) => [Math.max(8, Math.min(window.innerWidth - w - 8, px)), Math.max(8, Math.min(window.innerHeight - h - 8, py))];
  const start = clamp(x, y);
  if (fits(...start)) return start;
  for (let step = 1; step <= 14; step++) {
    const d = step * 40;
    for (const [dx, dy] of [[-d, 0], [0, d], [0, -d], [d, 0], [-d, d], [-d, -d]]) {
      const p = clamp(x + dx, y + dy);
      if (fits(...p)) return p;
    }
  }
  return start;
}

export async function note(stage, op) {
  const at = stage.point(op.at ?? (op.box ? [op.box[0], op.box[1]] : null), [80, 120]);
  const c = color(op.color || "yellow");
  const el = document.createElement("div");
  el.className = "note";
  el.dataset.interactive = "";
  el.textContent = str(op.text);
  el.style.background = c === color("yellow") ? "#fff1a8" : c.fill;
  el.style.setProperty("--tilt", `${(nextSeed() % 7) - 3}deg`);
  stage.layer.appendChild(el);
  const r = el.getBoundingClientRect();
  const [x, y] = clearSpot(stage, at[0], at[1], r.width, r.height);
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  await stage.pen.moveTo(x + 20, y + 20);
  el.classList.add("in");
  await sleep(450);
  return new HtmlMark(el);
}
