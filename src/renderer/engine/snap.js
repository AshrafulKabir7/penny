// Content-aware mark snapping and empty-region placement using the screenshot the model saw.
// Runs in both Electron and Chrome extension (pure DOM canvas, no Node APIs).

const MAX_W = 640;

export class ShotAnalyzer {
  constructor() {
    this.w = 0;
    this.h = 0;
    this.rgba = null;
    this.ready = Promise.resolve();
  }

  clear() {
    this.w = 0;
    this.h = 0;
    this.rgba = null;
  }

  /** Decodes a base64 JPEG from the main process / extension worker into a compact pixel buffer. */
  setBase64(b64) {
    if (!b64) return this.clear();
    this.ready = this._load(`data:image/jpeg;base64,${b64}`);
    return this.ready;
  }

  /** Decodes a background image URL (used in demo / capture mode). */
  setUrl(url) {
    if (!url) return this.clear();
    this.ready = this._load(url);
    return this.ready;
  }

  _load(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const scale = Math.min(1, MAX_W / (img.naturalWidth || 1));
          const w = Math.max(1, Math.round(img.naturalWidth * scale));
          const h = Math.max(1, Math.round(img.naturalHeight * scale));
          const c = document.createElement("canvas");
          c.width = w;
          c.height = h;
          const ctx = c.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);
          this.rgba = ctx.getImageData(0, 0, w, h).data;
          this.w = w;
          this.h = h;
        } catch {
          this.clear();
        }
        resolve();
      };
      img.onerror = () => {
        this.clear();
        resolve();
      };
      img.src = src;
    });
  }

  _px(x, y) {
    const cx = Math.max(0, Math.min(this.w - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(this.h - 1, Math.round(y)));
    const i = (cy * this.w + cx) * 4;
    return [this.rgba[i], this.rgba[i + 1], this.rgba[i + 2]];
  }

  _diff(a, b) {
    return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
  }

  /** Median RGB of pixels sampled around a box's border (estimates the local background color). */
  _borderBg(x0, y0, x1, y1) {
    const rs = [], gs = [], bs = [];
    const sample = (x, y) => {
      const [r, g, b] = this._px(x, y);
      rs.push(r);
      gs.push(g);
      bs.push(b);
    };
    const stepX = Math.max(1, Math.floor((x1 - x0) / 14));
    const stepY = Math.max(1, Math.floor((y1 - y0) / 10));
    for (let x = x0; x <= x1; x += stepX) {
      sample(x, y0);
      sample(x, y1);
    }
    for (let y = y0; y <= y1; y += stepY) {
      sample(x0, y);
      sample(x1, y);
    }
    const med = (arr) => {
      arr.sort((a, b) => a - b);
      return arr[arr.length >> 1] ?? 255;
    };
    return [med(rs), med(gs), med(bs)];
  }

  /**
   * Conservatively tightens a model's [x0, y0, x1, y1] box (in window px) to hug the real visual content inside it.
   * Falls back to the original box if the screenshot isn't loaded or the region has no clear foreground.
   */
  tightenBox(box, viewW, viewH) {
    if (!this.rgba || !viewW || !viewH) return box;
    const [bx0, by0, bx1, by1] = box;
    const bw = bx1 - bx0;
    const bh = by1 - by0;
    // Skip tiny or full-screen boxes.
    if (bw < 14 || bh < 10 || bw > viewW * 0.65 || bh > viewH * 0.65) return box;

    const sx = this.w / viewW;
    const sy = this.h / viewH;
    const padX = Math.min(12, bw * 0.12) * sx;
    const padY = Math.min(10, bh * 0.14) * sy;
    const rx0 = Math.max(0, Math.floor(bx0 * sx - padX));
    const ry0 = Math.max(0, Math.floor(by0 * sy - padY));
    const rx1 = Math.min(this.w - 1, Math.ceil(bx1 * sx + padX));
    const ry1 = Math.min(this.h - 1, Math.ceil(by1 * sy + padY));
    if (rx1 - rx0 < 4 || ry1 - ry0 < 4) return box;

    const bg = this._borderBg(rx0, ry0, rx1, ry1);
    const thresh = 72; // sum of |dR|+|dG|+|dB|
    let minX = rx1, maxX = rx0, minY = ry1, maxY = ry0, hits = 0;
    const total = (rx1 - rx0 + 1) * (ry1 - ry0 + 1);
    for (let y = ry0; y <= ry1; y++) {
      for (let x = rx0; x <= rx1; x++) {
        if (this._diff(this._px(x, y), bg) > thresh) {
          hits++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const ratio = hits / Math.max(1, total);
    if (hits < 8 || ratio < 0.015 || ratio > 0.92) return box;

    const nx0 = Math.max(0, minX / sx - 4);
    const ny0 = Math.max(0, minY / sy - 3);
    const nx1 = Math.min(viewW, (maxX + 1) / sx + 4);
    const ny1 = Math.min(viewH, (maxY + 1) / sy + 3);
    const nw = nx1 - nx0;
    const nh = ny1 - ny0;
    // Be conservative: don't collapse to a tiny speck or expand wildly.
    if (nw < Math.min(16, bw * 0.25) || nh < Math.min(12, bh * 0.25)) return box;
    if (nw > bw * 1.25 || nh > bh * 1.25) return box;
    return [nx0, ny0, nx1, ny1];
  }

  /**
   * Nudges a label/arrow anchor point (in window px) slightly onto the nearest high-contrast edge if it landed in
   * empty whitespace, within a small radius.
   */
  snapAnchor(pt, viewW, viewH) {
    if (!this.rgba || !viewW || !viewH) return pt;
    const sx = this.w / viewW;
    const sy = this.h / viewH;
    const cx = Math.round(pt[0] * sx);
    const cy = Math.round(pt[1] * sy);
    if (cx < 2 || cy < 2 || cx >= this.w - 2 || cy >= this.h - 2) return pt;
    const grad = (x, y) => {
      const l = this._px(x - 1, y);
      const r = this._px(x + 1, y);
      const u = this._px(x, y - 1);
      const d = this._px(x, y + 1);
      return this._diff(l, r) + this._diff(u, d);
    };
    if (grad(cx, cy) > 90) return pt; // already on an edge
    const R = Math.max(4, Math.round(22 * sx));
    let best = null;
    let bestScore = 0;
    for (let dy = -R; dy <= R; dy += 2) {
      for (let dx = -R; dx <= R; dx += 2) {
        const d2 = dx * dx + dy * dy;
        if (d2 > R * R || d2 === 0) continue;
        const x = cx + dx;
        const y = cy + dy;
        if (x < 1 || y < 1 || x >= this.w - 1 || y >= this.h - 1) continue;
        const g = grad(x, y);
        if (g < 100) continue;
        const score = g / (1 + Math.sqrt(d2) * 0.35);
        if (score > bestScore) {
          bestScore = score;
          best = [x / sx, y / sy];
        }
      }
    }
    return best || pt;
  }

  /** Average local contrast energy inside a rectangle (lower = cleaner, emptier background). */
  regionBusyness(x, y, w, h, viewW, viewH) {
    if (!this.rgba || !viewW || !viewH) return 0;
    const sx = this.w / viewW;
    const sy = this.h / viewH;
    const x0 = Math.max(1, Math.floor(x * sx));
    const y0 = Math.max(1, Math.floor(y * sy));
    const x1 = Math.min(this.w - 2, Math.ceil((x + w) * sx));
    const y1 = Math.min(this.h - 2, Math.ceil((y + h) * sy));
    let sum = 0;
    let count = 0;
    for (let py = y0; py <= y1; py += 4) {
      for (let px = x0; px <= x1; px += 4) {
        sum += this._diff(this._px(px - 1, py), this._px(px + 1, py)) + this._diff(this._px(px, py - 1), this._px(px, py + 1));
        count++;
      }
    }
    return count ? sum / count : 0;
  }

  /**
   * Picks a clean [x, y] for a card of size (w, h), starting from the model's preferred [prefX, prefY].
   * Avoids overlapping `avoidRects` (marks, cards, scenes) and prefers quieter parts of the screenshot.
   */
  findEmptySpot(prefX, prefY, w, h, avoidRects, viewW, viewH, bottomClear = 140) {
    const clamp = (x, y) => [
      Math.max(12, Math.min(viewW - w - 12, x)),
      Math.max(12, Math.min(viewH - h - bottomClear, y)),
    ];
    const overlapArea = (x, y) => {
      let area = 0;
      for (const b of avoidRects) {
        const ox = Math.max(0, Math.min(x + w, b.right + 10) - Math.max(x, b.left - 10));
        const oy = Math.max(0, Math.min(y + h, b.bottom + 10) - Math.max(y, b.top - 10));
        area += ox * oy;
      }
      return area;
    };
    const [px, py] = clamp(prefX, prefY);
    const prefOv = overlapArea(px, py);
    const prefBusy = this.regionBusyness(px, py, w, h, viewW, viewH);
    // If the model's spot is completely clear of other overlays and reasonably calm, keep it!
    if (prefOv === 0 && prefBusy < 45) return [px, py];

    const candidates = [
      [px, py],
      [viewW - w - 24, 56],
      [viewW - w - 24, Math.max(56, viewH - h - bottomClear - 16)],
      [24, 56],
      [24, Math.max(56, viewH - h - bottomClear - 16)],
      [viewW - w - 24, Math.round((viewH - bottomClear - h) / 2)],
      [24, Math.round((viewH - bottomClear - h) / 2)],
      [Math.round((viewW - w) / 2), 56],
    ].map(([cx, cy]) => clamp(cx, cy));

    let best = [px, py];
    let bestScore = Infinity;
    for (const [cx, cy] of candidates) {
      const ov = overlapArea(cx, cy);
      const busy = this.regionBusyness(cx, cy, w, h, viewW, viewH);
      const dist = Math.hypot(cx - px, cy - py) / Math.max(1, viewW);
      const score = ov * 10 + busy * 1.4 + dist * 28;
      if (score < bestScore) {
        bestScore = score;
        best = [cx, cy];
      }
    }
    return best;
  }
}
