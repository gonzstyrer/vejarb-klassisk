// Klassisk, deterministisk PDF-vektor- og billeddetektion af røde spærringslinjer, gule omkørsler og O45-striber (100 % uden AI)

// Convert RGB (0..255) to HSV (h in 0..360, s in 0..1, v in 0..1)
export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

export function isClosureRedRgb(r, g, b) {
  const { h, s, v } = rgbToHsv(r, g, b);
  return (h <= 14 || h >= 340) && s >= 0.48 && v >= 0.38 && r >= 135 && r - Math.max(g, b) >= 55;
}

export function isDetourYellowRgb(r, g, b) {
  const { h, s, v } = rgbToHsv(r, g, b);
  return h >= 42 && h <= 68 && s >= 0.55 && v >= 0.65 && r >= 180 && g >= 165 && b <= 105;
}

// Douglas-Peucker polyline simplification (pixel space)
export function simplifyPolyline2D(pts, epsilon = 4) {
  if (!Array.isArray(pts) || pts.length <= 2) return pts || [];
  const distToSeg = (p, a, b) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  };
  let maxD = 0;
  let idx = 0;
  const end = pts.length - 1;
  for (let i = 1; i < end; i++) {
    const d = distToSeg(pts[i], pts[0], pts[end]);
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD > epsilon) {
    const left = simplifyPolyline2D(pts.slice(0, idx + 1), epsilon);
    const right = simplifyPolyline2D(pts.slice(idx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0], pts[end]];
}

// Extract ordered centerline polyline along a connected component's principal axis (handles straight & gently curved roads)
function extractComponentPolyline(points, width, height) {
  if (points.length < 2) return [];
  let meanX = 0;
  let meanY = 0;
  for (const p of points) {
    meanX += p.x;
    meanY += p.y;
  }
  meanX /= points.length;
  meanY /= points.length;

  // Principal axis via 2x2 covariance matrix
  let cxx = 0;
  let cxy = 0;
  let cyy = 0;
  for (const p of points) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    cxx += dx * dx;
    cxy += dx * dy;
    cyy += dy * dy;
  }
  const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const ux = Math.cos(theta);
  const uy = Math.sin(theta);

  // Project every pixel onto principal axis and bin into slices to follow bends cleanly
  let minT = Infinity;
  let maxT = -Infinity;
  const projected = points.map((p) => {
    const t = (p.x - meanX) * ux + (p.y - meanY) * uy;
    if (t < minT) minT = t;
    if (t > maxT) maxT = t;
    return { p, t };
  });
  const span = maxT - minT;
  if (span < 12) return [];

  const binCount = Math.max(2, Math.min(18, Math.round(span / 18)));
  const bins = Array.from({ length: binCount }, () => ({ sx: 0, sy: 0, n: 0 }));
  for (const item of projected) {
    const bi = Math.min(binCount - 1, Math.floor(((item.t - minT) / Math.max(span, 1e-6)) * binCount));
    bins[bi].sx += item.p.x;
    bins[bi].sy += item.p.y;
    bins[bi].n++;
  }

  const rawLine = bins
    .filter((b) => b.n > 0)
    .map((b) => ({ x: b.sx / b.n, y: b.sy / b.n }));
  const simplified = simplifyPolyline2D(rawLine, Math.max(3, span * 0.03));
  return simplified.map((p) => ({
    nx: Number((p.x / Math.max(width, 1)).toFixed(5)),
    ny: Number((p.y / Math.max(height, 1)).toFixed(5)),
    x: p.x,
    y: p.y,
  }));
}

/**
 * Classic pixel/HSV detector for red closure lines, colored work zones, and red/white O45 barrier clusters.
 * Pure JS on ImageData (zero AI, zero external binaries — works in both browser and Node unit tests).
 */
export function detectClosureFeaturesFromImageData(
  imageData,
  { minLineSpanPx = 28, minRedPixels = 35, ignoreBorderFrac = 0.01 } = {}
) {
  const { width, height, data } = imageData || {};
  if (!width || !height || !data) {
    return { redSegments: [], o45Candidates: [], yellowPixelRatio: 0, redPixelCount: 0 };
  }

  // Downsample large images to ~900 px max side for fast, consistent connected-component analysis
  const stride = Math.max(1, Math.floor(Math.max(width, height) / 900));
  const gw = Math.max(1, Math.floor(width / stride));
  const gh = Math.max(1, Math.floor(height / stride));

  const redMask = new Uint8Array(gw * gh);
  const whiteMask = new Uint8Array(gw * gh);
  const yellowMask = new Uint8Array(gw * gh);
  const darkMask = new Uint8Array(gw * gh);
  let redCount = 0;
  let yellowCount = 0;

  const bx = Math.floor(gw * ignoreBorderFrac);
  const by = Math.floor(gh * ignoreBorderFrac);

  for (let gy = by; gy < gh - by; gy++) {
    const sy = gy * stride;
    for (let gx = bx; gx < gw - bx; gx++) {
      const sx = gx * stride;
      const off = (sy * width + sx) * 4;
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      const idx = gy * gw + gx;
      if (isClosureRedRgb(r, g, b)) {
        redMask[idx] = 1;
        redCount++;
      } else if (r >= 225 && g >= 225 && b >= 225) {
        whiteMask[idx] = 1;
      } else if (isDetourYellowRgb(r, g, b)) {
        yellowMask[idx] = 1;
        yellowCount++;
      } else if (r <= 80 && g <= 80 && b <= 80) {
        darkMask[idx] = 1;
      }
    }
  }

  // Morphological 1-pixel closing (dilate then keep original centers) so dashed red lines link across small 2px gaps
  const bridged = new Uint8Array(redMask);
  for (let gy = 1; gy < gh - 1; gy++) {
    for (let gx = 1; gx < gw - 1; gx++) {
      const idx = gy * gw + gx;
      if (redMask[idx]) continue;
      // Bridge small 1-2 px gaps along horizontal/vertical/diagonal lines
      if (
        (redMask[idx - 1] && redMask[idx + 1]) ||
        (redMask[idx - gw] && redMask[idx + gw]) ||
        (redMask[idx - gw - 1] && redMask[idx + gw + 1]) ||
        (redMask[idx - gw + 1] && redMask[idx + gw - 1])
      ) {
        bridged[idx] = 1;
      }
    }
  }

  // Connected components via iterative BFS
  const visited = new Uint8Array(gw * gh);
  const queue = new Int32Array(gw * gh);
  const redSegments = [];
  const o45Candidates = [];
  const scaledMinSpan = minLineSpanPx / stride;
  const scaledMinPx = Math.max(8, Math.round(minRedPixels / (stride * stride)));

  for (let gy = by; gy < gh - by; gy++) {
    for (let gx = bx; gx < gw - bx; gx++) {
      const startIdx = gy * gw + gx;
      if (!bridged[startIdx] || visited[startIdx]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = startIdx;
      visited[startIdx] = 1;

      const pts = [];
      let minX = gx;
      let maxX = gx;
      let minY = gy;
      let maxY = gy;
      let whiteNeighbors = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % gw;
        const cy = (cur - cx) / gw;
        pts.push({ x: cx, y: cy });
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= gh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= gw) continue;
            const nIdx = ny * gw + nx;
            if (whiteMask[nIdx]) whiteNeighbors++;
            if (bridged[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }

      const spanX = maxX - minX;
      const spanY = maxY - minY;
      const diagSpan = Math.hypot(spanX, spanY);

      // Ignore huge title-block banners or tiny noise dots
      if (pts.length < scaledMinPx || diagSpan > Math.max(gw, gh) * 0.92) continue;

      // Classify: elongated red stroke/corridor vs compact red/white striped O45 barrier candidate
      const fillRatio = pts.length / Math.max(1, (spanX + 1) * (spanY + 1));
      const whiteBorderRatio = whiteNeighbors / Math.max(1, pts.length);

      if (diagSpan >= scaledMinSpan && fillRatio < 0.72) {
        const poly = extractComponentPolyline(pts, gw, gh);
        if (poly.length >= 2) {
          redSegments.push({
            points: poly.map((p) => [p.nx, p.ny]),
            pixelCount: pts.length * stride * stride,
            spanPx: Math.round(diagSpan * stride),
            source: 'hsv-red-line',
          });
        }
      } else if (diagSpan >= 6 / stride && diagSpan <= 55 / stride && whiteBorderRatio >= 0.45) {
        // Compact red element directly bordered by bright white stripes -> possible O45 barrier segment
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        o45Candidates.push({
          nx: Number((cx / gw).toFixed(5)),
          ny: Number((cy / gh).toFixed(5)),
          spanPx: Math.round(diagSpan * stride),
          score: Number(Math.min(1, whiteBorderRatio / 2.2).toFixed(2)),
        });
      }
    }
  }

// Trace a straight black/dark leader line ("callout pin") extending outward from an O45 barrier icon
// toward its actual anchor dot on the road (common on 1:10.000+ Danish roadwork plans like Brønderslev/CAD plans).
function traceO45CalloutTip(data, width, height, box) {
  const cx = (box.minX + box.maxX) * 0.5;
  const cy = (box.minY + box.maxY) * 0.5;
  const isDark = (x, y) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 1 || ix >= width - 1 || iy < 1 || iy >= height - 1) return false;
    const o = (iy * width + ix) * 4;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    return r < 95 && g < 95 && b < 95 && Math.max(r, g, b) - Math.min(r, g, b) < 35;
  };
  const isDarkNear = (x, y) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (isDark(x + dx, y + dy)) return true;
      }
    }
    return false;
  };

  // Sample perimeter points just outside the O45 barrier bounding box (two rings: 6 px and 14 px,
  // so callout pins starting past a yellow Z93 warning lamp on the bottom edge of the barrier are also caught!)
  const seeds = [];
  for (const pad of [6, 14]) {
    const x0 = Math.max(2, Math.floor(box.minX - pad));
    const x1 = Math.min(width - 3, Math.ceil(box.maxX + pad));
    const y0 = Math.max(2, Math.floor(box.minY - pad));
    const y1 = Math.min(height - 3, Math.ceil(box.maxY + pad));
    for (let x = x0; x <= x1; x += 2) {
      if (isDark(x, y0)) seeds.push([x, y0]);
      if (isDark(x, y1)) seeds.push([x, y1]);
    }
    for (let y = y0 + 2; y < y1; y += 2) {
      if (isDark(x0, y)) seeds.push([x0, y]);
      if (isDark(x1, y)) seeds.push([x1, y]);
    }
  }
  if (!seeds.length) return null;

  const minLen = Math.max(24, Math.min(width, height) * 0.018);
  const maxLen = Math.min(260, Math.max(width, height) * 0.13);
  let bestTip = null;
  let bestLen = 0;

  for (const [sx, sy] of seeds) {
    const outAng = Math.atan2(sy - cy, sx - cx);
    // Cast rays in a ±55° cone pointing outward from the O45 icon in 5° increments
    for (let dDeg = -55; dDeg <= 55; dDeg += 5) {
      const ang = outAng + (dDeg * Math.PI) / 180;
      const ux = Math.cos(ang);
      const uy = Math.sin(ang);
      let len = 0;
      let misses = 0;
      let lastHit = 0;
      for (let t = 2; t <= maxLen; t += 2) {
        const px = sx + ux * t;
        const py = sy + uy * t;
        if (isDarkNear(px, py)) {
          lastHit = t;
          misses = 0;
        } else {
          misses++;
          if (misses >= 3) break;
        }
      }
      len = lastHit;
      if (len >= minLen && len > bestLen) {
        // Reject thick solid black borders, title-blocks, or black roadworks icons by verifying the leader line is narrow along its length
        let perpHits = 0;
        for (const frac of [0.25, 0.5, 0.75]) {
          const mx = sx + ux * (len * frac);
          const my = sy + uy * (len * frac);
          if (isDark(mx - uy * 5, my + ux * 5)) perpHits++;
          if (isDark(mx + uy * 5, my - ux * 5)) perpHits++;
        }
        if (perpHits >= 2) continue;
        bestLen = len;
        bestTip = {
          nx: Number(Math.max(0, Math.min(1, (sx + ux * len) / width)).toFixed(5)),
          ny: Number(Math.max(0, Math.min(1, (sy + uy * len) / height)).toFixed(5)),
          lenPx: Math.round(len),
        };
      }
    }
  }
  return bestTip;
}

  // Dedicated high-resolution O45 barrier detector (runs WITHOUT 1-px bridging and at up to 2400 px resolution
  // so small/tilted red-white striped O45 barriers on 1:10.000-1:25.000 overview maps never melt together or vanish!)
  const o45Stride = Math.max(1, Math.floor(Math.max(width, height) / 2400));
  const ow = Math.max(1, Math.floor(width / o45Stride));
  const oh = Math.max(1, Math.floor(height / o45Stride));
  const o45RedMask = new Uint8Array(ow * oh);
  const o45LightMask = new Uint8Array(ow * oh);
  const obx = Math.floor(ow * ignoreBorderFrac);
  const oby = Math.floor(oh * ignoreBorderFrac);

  for (let gy = oby; gy < oh - oby; gy++) {
    const sy = gy * o45Stride;
    for (let gx = obx; gx < ow - obx; gx++) {
      const sx = gx * o45Stride;
      const off = (sy * width + sx) * 4;
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      const idx = gy * ow + gx;
      if (isClosureRedRgb(r, g, b)) {
        o45RedMask[idx] = 1;
      } else if (0.299 * r + 0.587 * g + 0.114 * b >= 208) {
        // White or light road/yellow-highway background bordering O45 stripes
        o45LightMask[idx] = 1;
      }
    }
  }

  const o45Visited = new Uint8Array(ow * oh);
  const o45Queue = new Int32Array(ow * oh);
  const o45Stripes = [];
  const borderedO45 = [];
  for (let gy = oby; gy < oh - oby; gy++) {
    for (let gx = obx; gx < ow - obx; gx++) {
      const startIdx = gy * ow + gx;
      if (!o45RedMask[startIdx] || o45Visited[startIdx]) continue;
      let head = 0;
      let tail = 0;
      o45Queue[tail++] = startIdx;
      o45Visited[startIdx] = 1;
      let minX = gx, maxX = gx, minY = gy, maxY = gy;
      let lightNeighbors = 0;
      let cnt = 0;
      while (head < tail) {
        const cur = o45Queue[head++];
        const cx = cur % ow;
        const cy = (cur - cx) / ow;
        cnt++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= oh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= ow) continue;
            const nIdx = ny * ow + nx;
            if (o45LightMask[nIdx]) lightNeighbors++;
            if (o45RedMask[nIdx] && !o45Visited[nIdx]) {
              o45Visited[nIdx] = 1;
              o45Queue[tail++] = nIdx;
            }
          }
        }
      }
      const spanX = maxX - minX;
      const spanY = maxY - minY;
      const diagSpan = Math.hypot(spanX, spanY) * o45Stride;
      const areaPx = cnt * o45Stride * o45Stride;
      const lightRatio = lightNeighbors / Math.max(1, cnt);
      // Case A: Individual unbordered O45 red stripe (compact 5..900 px area, 3..55 px span, bordered by white/light pixels)
      if (areaPx >= 5 && areaPx <= 900 && diagSpan >= 3 && diagSpan <= 55 && lightRatio >= 0.35) {
        o45Stripes.push({
          nx: Number((((minX + maxX) * 0.5) / ow).toFixed(5)),
          ny: Number((((minY + maxY) * 0.5) / oh).toFixed(5)),
          spanPx: Math.round(diagSpan),
          areaPx,
        });
      }
      // Case B: Red-bordered O45 barrier (single connected red frame enclosing 2..7 white diagonal stripe holes)
      if (areaPx >= 180 && areaPx <= 6000 && diagSpan >= 24 && diagSpan <= 180 && spanX >= 6 && spanY >= 6) {
        const bw = spanX + 3;
        const bh = spanY + 3;
        if (bw * bh <= 40000) {
          const ext = new Uint8Array(bw * bh);
          const hq = new Int32Array(bw * bh);
          let hHead = 0, hTail = 0;
          const isLocalRed = (lx, ly) => {
            const gx2 = minX - 1 + lx;
            const gy2 = minY - 1 + ly;
            if (gx2 < 0 || gx2 >= ow || gy2 < 0 || gy2 >= oh) return false;
            return o45RedMask[gy2 * ow + gx2] === 1;
          };
          // Seed flood-fill from padded border (always outside the red frame)
          for (let lx = 0; lx < bw; lx++) {
            ext[lx] = 1; hq[hTail++] = lx;
            const bIdx = (bh - 1) * bw + lx;
            ext[bIdx] = 1; hq[hTail++] = bIdx;
          }
          for (let ly = 1; ly < bh - 1; ly++) {
            const lIdx = ly * bw;
            ext[lIdx] = 1; hq[hTail++] = lIdx;
            const rIdx = ly * bw + (bw - 1);
            ext[rIdx] = 1; hq[hTail++] = rIdx;
          }
          while (hHead < hTail) {
            const cur = hq[hHead++];
            const lx = cur % bw;
            const ly = (cur - lx) / bw;
            const nbs = [
              [lx - 1, ly], [lx + 1, ly], [lx, ly - 1], [lx, ly + 1],
            ];
            for (const [nx2, ny2] of nbs) {
              if (nx2 < 0 || nx2 >= bw || ny2 < 0 || ny2 >= bh) continue;
              const ni = ny2 * bw + nx2;
              if (ext[ni] || isLocalRed(nx2, ny2)) continue;
              ext[ni] = 1;
              hq[hTail++] = ni;
            }
          }
          // Count enclosed interior white/light holes (the diagonal white stripes inside a red-bordered O45 barrier!)
          const holes = [];
          for (let ly = 1; ly < bh - 1; ly++) {
            for (let lx = 1; lx < bw - 1; lx++) {
              const li = ly * bw + lx;
              if (ext[li] || isLocalRed(lx, ly)) continue;
              let hh = 0, ht = 0;
              hq[ht++] = li;
              ext[li] = 1;
              let hCnt = 0, hLight = 0, sxH = 0, syH = 0;
              while (hh < ht) {
                const c2 = hq[hh++];
                const cx2 = c2 % bw;
                const cy2 = (c2 - cx2) / bw;
                hCnt++;
                sxH += minX - 1 + cx2;
                syH += minY - 1 + cy2;
                const gx2 = minX - 1 + cx2;
                const gy2 = minY - 1 + cy2;
                if (gx2 >= 0 && gx2 < ow && gy2 >= 0 && gy2 < oh && o45LightMask[gy2 * ow + gx2]) hLight++;
                const nbs = [
                  [cx2 - 1, cy2], [cx2 + 1, cy2], [cx2, cy2 - 1], [cx2, cy2 + 1],
                ];
                for (const [nx2, ny2] of nbs) {
                  if (nx2 < 0 || nx2 >= bw || ny2 < 0 || ny2 >= bh) continue;
                  const ni = ny2 * bw + nx2;
                  if (ext[ni] || isLocalRed(nx2, ny2)) continue;
                  ext[ni] = 1;
                  hq[ht++] = ni;
                }
              }
              const hAreaPx = hCnt * o45Stride * o45Stride;
              if (hAreaPx >= 10 && hAreaPx <= areaPx * 0.65 && hLight / Math.max(1, hCnt) >= 0.45) {
                holes.push({ cx: sxH / hCnt, cy: syH / hCnt, areaPx: hAreaPx });
              }
            }
          }
          if (holes.length >= 2 && holes.length <= 8) {
            // Use the centroid of the enclosed white stripes (immune to any red detour arrow touching one corner!)
            const cxMean = holes.reduce((s, h) => s + h.cx, 0) / holes.length;
            const cyMean = holes.reduce((s, h) => s + h.cy, 0) / holes.length;
            borderedO45.push({
              nx: Number((cxMean / ow).toFixed(5)),
              ny: Number((cyMean / oh).toFixed(5)),
              calloutTip: null,
              stripes: holes.length + 1,
              source: 'o45-bordered-barrier',
            });
          }
        }
      }
    }
  }

  // Merge nearby O45 stripe pieces (an O45 barrier has 2-7 similarly-sized red stripes separated by white stripes!)
  const mergedO45 = [];
  const used = new Uint8Array(o45Stripes.length);
  for (let i = 0; i < o45Stripes.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const cluster = [o45Stripes[i]];
    // Iteratively grow cluster with similar-sized stripes so thick O45 barriers never merge into thin red dashed detour lines
    for (let k = 0; k < cluster.length; k++) {
      const ref = cluster[k];
      const maxLinkPx = Math.max(22, Math.min(46, (ref.spanPx || 10) * 2.4));
      for (let j = 0; j < o45Stripes.length; j++) {
        if (used[j]) continue;
        const cand = o45Stripes[j];
        const areaRatio = Math.max(ref.areaPx, cand.areaPx) / Math.max(1, Math.min(ref.areaPx, cand.areaPx));
        if (areaRatio > 2.6) continue;
        const d = Math.hypot((cand.nx - ref.nx) * width, (cand.ny - ref.ny) * height);
        if (d <= maxLinkPx) {
          used[j] = 1;
          cluster.push(cand);
        }
      }
    }
    // Reject long dashed lines (> 9 dashes or > 140 px bounding box — e.g. red dashed detour routes)
    let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity;
    for (const c of cluster) {
      const px = c.nx * width;
      const py = c.ny * height;
      const r = Math.max(6, (c.spanPx || 10) * 0.5);
      if (px - r < bMinX) bMinX = px - r;
      if (px + r > bMaxX) bMaxX = px + r;
      if (py - r < bMinY) bMinY = py - r;
      if (py + r > bMaxY) bMaxY = py + r;
    }
    const clusterSpanPx = Math.hypot(bMaxX - bMinX, bMaxY - bMinY);
    if (cluster.length > 9 || clusterSpanPx > 140) continue;

    // Require >= 3 stripes for very tiny fragments (< 14 px area), or >= 2 stripes for normal-sized stripes
    const avgArea = cluster.reduce((s, c) => s + c.areaPx, 0) / cluster.length;
    if (cluster.length >= 3 || (cluster.length >= 2 && avgArea >= 16)) {
      const avgX = cluster.reduce((s, c) => s + c.nx, 0) / cluster.length;
      const avgY = cluster.reduce((s, c) => s + c.ny, 0) / cluster.length;
      const calloutTip = traceO45CalloutTip(data, width, height, { minX: bMinX, maxX: bMaxX, minY: bMinY, maxY: bMaxY });
      mergedO45.push({
        nx: Number(avgX.toFixed(5)),
        ny: Number(avgY.toFixed(5)),
        calloutTip: calloutTip || null,
        stripes: cluster.length,
        avgArea: Math.round(avgArea),
        source: 'o45-stripe-cluster',
      });
    }
  }
  for (const bo of borderedO45) {
    const dup = mergedO45.some((m) => Math.hypot((m.nx - bo.nx) * width, (m.ny - bo.ny) * height) < 30);
    if (!dup) mergedO45.push(bo);
  }

  // Filter out thin straight red callout arrows originating from large yellow/white info boxes (e.g. Colas/Ndr Truevej/Valsgård)
  const filteredRedSegments = redSegments.filter((seg) => {
    if (!seg.points || seg.points.length !== 2) return true;
    const thickness = seg.pixelCount / Math.max(1, seg.spanPx);
    if (thickness > 5.5) return true; // Thick painted road closure stroke — keep!
    // Check if either endpoint sits inside/adjacent to a large yellow info box or is a thin straight dashed-arrow fragment
    const [p0, p1] = seg.points;
    const nearYellowBox = (nx, ny) => {
      const cx = Math.round(nx * gw);
      const cy = Math.round(ny * gh);
      let yHits = 0;
      for (let dy = -12; dy <= 12; dy += 2) {
        for (let dx = -12; dx <= 12; dx += 2) {
          const xx = cx + dx;
          const yy = cy + dy;
          if (xx >= 0 && xx < gw && yy >= 0 && yy < gh && yellowMask[yy * gw + xx]) yHits++;
        }
      }
      return yHits >= 28;
    };
    if (nearYellowBox(p0[0], p0[1]) || nearYellowBox(p1[0], p1[1])) return false;
    return true;
  });

  // Detect yellow detour signs / arrows (O41/F14 yellow plaques with dark/black border)
  const yellowVisited = new Uint8Array(gw * gh);
  const yellowSigns = [];
  const minYellowPx = Math.max(12, Math.round(40 / (stride * stride)));
  for (let gy = by; gy < gh - by; gy++) {
    for (let gx = bx; gx < gw - bx; gx++) {
      const startIdx = gy * gw + gx;
      if (!yellowMask[startIdx] || yellowVisited[startIdx]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = startIdx;
      yellowVisited[startIdx] = 1;
      let count = 0;
      let minX = gx;
      let maxX = gx;
      let minY = gy;
      let maxY = gy;
      let darkNeighbors = 0;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % gw;
        const cy = (cur - cx) / gw;
        count++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= gh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= gw) continue;
            const nIdx = ny * gw + nx;
            if (darkMask[nIdx]) darkNeighbors++;
            if (yellowMask[nIdx] && !yellowVisited[nIdx]) {
              yellowVisited[nIdx] = 1;
              queue[tail++] = nIdx;
            }
          }
        }
      }

      const spanPx = Math.hypot(maxX - minX, maxY - minY) * stride;
      if (count >= minYellowPx && spanPx >= 14 && spanPx <= 145 && darkNeighbors >= 3) {
        yellowSigns.push({
          nx: Number(((minX + maxX) / 2 / gw).toFixed(5)),
          ny: Number(((minY + maxY) / 2 / gh).toFixed(5)),
          spanPx: Math.round(spanPx),
          source: 'yellow-detour-sign',
        });
      }
    }
  }

  // Sort filtered red segments by length/importance (longest first)
  filteredRedSegments.sort((a, b) => b.spanPx - a.spanPx);

  return {
    redSegments: filteredRedSegments.slice(0, 12),
    o45Candidates: mergedO45.slice(0, 16),
    yellowSigns: yellowSigns.slice(0, 16),
    yellowPixelRatio: Number((yellowCount / Math.max(1, gw * gh)).toFixed(4)),
    redPixelCount: redCount * stride * stride,
  };
}

// Extract native red vector strokes directly from a pdf.js page's operator list (zero raster noise!)
export async function extractPdfRedVectorPaths(pdfPage, pdfjsLib) {
  if (!pdfPage || !pdfjsLib?.OPS) return [];
  const OPS = pdfjsLib.OPS;
  const viewport = pdfPage.getViewport({ scale: 1 });
  const pageW = Math.max(viewport.width, 1);
  const pageH = Math.max(viewport.height, 1);
  const opList = await pdfPage.getOperatorList();
  const fnArr = opList.fnArray || [];
  const argsArr = opList.argsArray || [];

  const mulMat = (m1, m2) => [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
  const applyMat = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

  let ctm = [1, 0, 0, 1, 0, 0];
  let strokeRgb = [0, 0, 0];
  let fillRgb = [0, 0, 0];
  const stack = [];
  let currentPath = [];
  const redPaths = [];

  const parseRgbArgs = (args) => {
    if (!Array.isArray(args) || !args.length) return null;
    if (typeof args[0] === 'string' && args[0].startsWith('#') && args[0].length === 7) {
      return [
        parseInt(args[0].slice(1, 3), 16),
        parseInt(args[0].slice(3, 5), 16),
        parseInt(args[0].slice(5, 7), 16),
      ];
    }
    if (args.length >= 3 && typeof args[0] === 'number') {
      const [r, g, b] = args;
      const scale = r <= 1 && g <= 1 && b <= 1 ? 255 : 1;
      return [Math.round(r * scale), Math.round(g * scale), Math.round(b * scale)];
    }
    return null;
  };

  const flushPath = (rgb = strokeRgb) => {
    if (currentPath.length >= 2 && isClosureRedRgb(rgb[0], rgb[1], rgb[2])) {
      // Transform PDF points into normalized viewport coordinates [0..1, 0..1]
      const vpPts = currentPath.map(([px, py]) => {
        const [ux, uy] = applyMat(ctm, px, py);
        const [vx, vy] = viewport.convertToViewportPoint(ux, uy);
        return { x: vx, y: vy, nx: vx / pageW, ny: vy / pageH };
      });
      // Measure path span in PDF points
      let pathLen = 0;
      for (let i = 1; i < vpPts.length; i++) {
        pathLen += Math.hypot(vpPts[i].x - vpPts[i - 1].x, vpPts[i].y - vpPts[i - 1].y);
      }
      if (pathLen >= 18 && pathLen <= Math.max(pageW, pageH) * 2.5) {
        const simp = simplifyPolyline2D(vpPts, 2.5);
        redPaths.push({
          points: simp.map((p) => [Number((p.x / pageW).toFixed(5)), Number((p.y / pageH).toFixed(5))]),
          spanPx: Math.round(pathLen),
          source: 'pdf-vector-red',
        });
      }
    }
    currentPath = [];
  };

  const isStrokePaint = (op) =>
    op === OPS.stroke ||
    op === OPS.closeStroke ||
    op === OPS.fillStroke ||
    op === OPS.eoFillStroke ||
    op === OPS.closeFillStroke ||
    op === OPS.closeEOFillStroke;

  const isFillPaint = (op) => op === OPS.fill || op === OPS.eoFill;

  for (let i = 0; i < fnArr.length; i++) {
    const fn = fnArr[i];
    const args = argsArr[i];
    if (fn === OPS.save) {
      stack.push({ ctm: [...ctm], strokeRgb: [...strokeRgb], fillRgb: [...fillRgb] });
    } else if (fn === OPS.restore) {
      const prev = stack.pop();
      if (prev) {
        ctm = prev.ctm;
        strokeRgb = prev.strokeRgb;
        fillRgb = prev.fillRgb;
      }
    } else if (fn === OPS.transform && Array.isArray(args) && args.length === 6) {
      ctm = mulMat(ctm, args);
    } else if (fn === OPS.setStrokeRGBColor) {
      const rgb = parseRgbArgs(args);
      if (rgb) strokeRgb = rgb;
    } else if (fn === OPS.setFillRGBColor) {
      const rgb = parseRgbArgs(args);
      if (rgb) fillRgb = rgb;
    } else if (fn === OPS.setStrokeCMYKColor && Array.isArray(args) && args.length >= 4) {
      const [c, m, y, k] = args;
      strokeRgb = [
        Math.round(255 * (1 - c) * (1 - k)),
        Math.round(255 * (1 - m) * (1 - k)),
        Math.round(255 * (1 - y) * (1 - k)),
      ];
    } else if (fn === OPS.setFillCMYKColor && Array.isArray(args) && args.length >= 4) {
      const [c, m, y, k] = args;
      fillRgb = [
        Math.round(255 * (1 - c) * (1 - k)),
        Math.round(255 * (1 - m) * (1 - k)),
        Math.round(255 * (1 - y) * (1 - k)),
      ];
    } else if (fn === OPS.constructPath && Array.isArray(args) && args.length >= 2) {
      if (typeof args[0] === 'number') {
        // pdf.js v4 packed DrawOPS format: args = [paintOp, [Float32Array], minMax]
        const paintOp = args[0];
        const buf = Array.isArray(args[1]) ? args[1][0] : args[1];
        const paintRgb = isStrokePaint(paintOp) ? strokeRgb : isFillPaint(paintOp) ? fillRgb : null;
        if (paintRgb && buf && typeof buf.length === 'number') {
          let ci = 0;
          currentPath = [];
          while (ci < buf.length) {
            const cmd = buf[ci++];
            if (cmd === 0) {
              // moveTo(x, y)
              if (currentPath.length >= 2) flushPath(paintRgb);
              currentPath = [[buf[ci], buf[ci + 1]]];
              ci += 2;
            } else if (cmd === 1) {
              // lineTo(x, y)
              currentPath.push([buf[ci], buf[ci + 1]]);
              ci += 2;
            } else if (cmd === 2) {
              // curveTo(x1, y1, x2, y2, x3, y3)
              currentPath.push([buf[ci + 4], buf[ci + 5]]);
              ci += 6;
            } else if (cmd === 3) {
              // quadraticCurveTo(x1, y1, x2, y2)
              currentPath.push([buf[ci + 2], buf[ci + 3]]);
              ci += 4;
            } else if (cmd === 4) {
              // closePath
              if (currentPath.length >= 2) flushPath(paintRgb);
            } else {
              break;
            }
          }
          if (currentPath.length >= 2) flushPath(paintRgb);
          currentPath = [];
        }
      } else if (Array.isArray(args[0])) {
        // Legacy pdf.js v2/v3 format: args = [subOps[], coords[]]
        const subOps = args[0];
        const coords = args[1] || [];
        let ci = 0;
        for (const sop of subOps) {
          if (sop === OPS.moveTo) {
            if (currentPath.length >= 2) flushPath(strokeRgb);
            currentPath = [[coords[ci], coords[ci + 1]]];
            ci += 2;
          } else if (sop === OPS.lineTo) {
            currentPath.push([coords[ci], coords[ci + 1]]);
            ci += 2;
          } else if (sop === OPS.curveTo) {
            currentPath.push([coords[ci + 4], coords[ci + 5]]);
            ci += 6;
          } else if (sop === OPS.curveTo2 || sop === OPS.curveTo3) {
            currentPath.push([coords[ci + 2], coords[ci + 3]]);
            ci += 4;
          } else if (sop === OPS.rectangle) {
            ci += 4;
          }
        }
      }
    } else if (isStrokePaint(fn)) {
      flushPath(strokeRgb);
    } else if (fn === OPS.endPath || isFillPaint(fn)) {
      currentPath = [];
    }
  }

  redPaths.sort((a, b) => b.spanPx - a.spanPx);
  return redPaths.slice(0, 12);
}

// Normalized Cross-Correlation (NCC) template matcher for user-saved O45 sign templates (100 % classic, zero AI)
export function matchGrayTemplate(imageData, templateGray, tplW, tplH, { threshold = 0.72, step = 3 } = {}) {
  const { width, height, data } = imageData || {};
  if (!width || !height || !data || !templateGray || tplW < 6 || tplH < 6) return [];

  const n = tplW * tplH;
  let tMean = 0;
  for (let i = 0; i < n; i++) tMean += templateGray[i];
  tMean /= n;
  let tVar = 0;
  for (let i = 0; i < n; i++) {
    const d = templateGray[i] - tMean;
    tVar += d * d;
  }
  const tStd = Math.sqrt(tVar);
  if (tStd < 1e-4) return [];

  // Convert image to grayscale buffer once
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    gray[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  }

  const hits = [];
  for (let y = 0; y <= height - tplH; y += step) {
    for (let x = 0; x <= width - tplW; x += step) {
      let s = 0;
      for (let ty = 0; ty < tplH; ty++) {
        const row = (y + ty) * width + x;
        for (let tx = 0; tx < tplW; tx++) s += gray[row + tx];
      }
      const pMean = s / n;
      let cov = 0;
      let pVar = 0;
      for (let ty = 0; ty < tplH; ty++) {
        const row = (y + ty) * width + x;
        const tRow = ty * tplW;
        for (let tx = 0; tx < tplW; tx++) {
          const dp = gray[row + tx] - pMean;
          const dt = templateGray[tRow + tx] - tMean;
          cov += dp * dt;
          pVar += dp * dp;
        }
      }
      const denom = Math.sqrt(pVar) * tStd;
      if (denom > 1e-4) {
        const score = cov / denom;
        if (score >= threshold) {
          hits.push({
            nx: Number(((x + tplW / 2) / width).toFixed(5)),
            ny: Number(((y + tplH / 2) / height).toFixed(5)),
            score: Number(score.toFixed(3)),
          });
        }
      }
    }
  }

  // Non-maximum suppression
  hits.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const h of hits) {
    const tooClose = kept.some(
      (k) => Math.hypot((k.nx - h.nx) * width, (k.ny - h.ny) * height) < Math.max(tplW, tplH) * 0.7
    );
    if (!tooClose) kept.push(h);
    if (kept.length >= 12) break;
  }
  return kept;
}
