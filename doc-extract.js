// PDF-tekst med layout/titelblok, GeoPDF-detektion og lokal dansk OCR (Tesseract.js) — 100 % uden AI

import { utm32ToLatLon, parseDanishClosureText, countRealStreets } from './dk-parser.js';

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

// Reconstruct rotated / character-split CAD text runs from pdf.js textContent items
export function reconstructPdfTextRuns(rawItems, viewport) {
  const pageW = Math.max(viewport?.width || 1, 1);
  const pageH = Math.max(viewport?.height || 1, 1);
  const toVp = (px, py) =>
    typeof viewport?.convertToViewportPoint === 'function' ? viewport.convertToViewportPoint(px, py) : [px, py];

  const items = [];
  for (const it of rawItems || []) {
    const rawStr = String(it?.str || '');
    const str = rawStr.trim();
    if (!str) continue;
    const tx = Array.isArray(it.transform) && it.transform.length >= 6 ? it.transform : [1, 0, 0, 1, 0, 0];
    const [vx, vy] = toVp(tx[4], tx[5]);
    // Use vertical em-height hypot(tx[2], tx[3]) because CAD exports often scale horizontal width per narrow glyph (i, l, r, j)
    const fontSize = Math.max(4, Math.hypot(tx[2], tx[3]) || Math.abs(it.height || 0) || Math.hypot(tx[0], tx[1]) || 10);
    const [vx2, vy2] = toVp(tx[4] + tx[0], tx[5] + tx[1]);
    const dirLen = Math.hypot(vx2 - vx, vy2 - vy) || 1;
    const ux = (vx2 - vx) / dirLen;
    const uy = (vy2 - vy) / dirLen;
    const angle = Math.atan2(uy, ux);
    const isRotated = Math.abs(uy) > 0.08 || ux < 0;
    const w = Math.abs(it.width || 0) || str.length * fontSize * 0.52;
    const nx = Math.max(0, Math.min(1, vx / pageW));
    const ny = Math.max(0, Math.min(1, vy / pageH));
    items.push({ str, x: vx, y: vy, nx, ny, w, fontSize, ux, uy, angle, isRotated });
  }

  // Merge consecutive stream items that sit along the same rotated or character-split baseline
  const angleDiff = (a, b) => {
    let d = Math.abs(a - b) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return d;
  };

  const runs = [];
  for (const it of items) {
    const prev = runs[runs.length - 1];
    let merged = false;
    if (prev && angleDiff(prev.angle, it.angle) < 0.16) {
      const sizeRatio = Math.max(prev.fontSize, it.fontSize) / Math.max(1, Math.min(prev.fontSize, it.fontSize));
      if (sizeRatio <= 1.7) {
        const dx = it.x - prev.lastX;
        const dy = it.y - prev.lastY;
        const along = dx * prev.ux + dy * prev.uy;
        const perp = Math.abs(-dx * prev.uy + dy * prev.ux);
        const gap = along - prev.lastW;
        // Tight baseline continuity for rotated CAD glyph runs or horizontal kerning-split words
        const maxGap = prev.isRotated ? prev.fontSize * 1.45 : prev.fontSize * 0.28;
        if (perp <= prev.fontSize * 0.65 && along >= -prev.fontSize * 0.35 && gap <= maxGap) {
          const needsSpace = gap > prev.fontSize * 0.22;
          prev.str += (needsSpace ? ' ' : '') + it.str;
          prev.lastX = it.x;
          prev.lastY = it.y;
          prev.lastW = it.w;
          prev.endX = it.x + it.ux * it.w;
          prev.endY = it.y + it.uy * it.w;
          prev.nx = Math.max(0, Math.min(1, ((prev.x + prev.endX) / 2) / pageW));
          prev.ny = Math.max(0, Math.min(1, ((prev.y + prev.endY) / 2) / pageH));
          prev.count++;
          merged = true;
        } else if (prev.isRotated && perp <= prev.fontSize * 2.2 && Math.hypot(it.x - prev.x, it.y - prev.y) <= prev.fontSize * 3.5) {
          // Stacked multi-line rotated CAD callout (e.g. "Krydset ved" / "Vildsundvej/" / "Lyngbro")
          prev.str += ' ' + it.str;
          prev.x = it.x;
          prev.y = it.y;
          prev.lastX = it.x;
          prev.lastY = it.y;
          prev.lastW = it.w;
          prev.endX = it.x + it.ux * it.w;
          prev.endY = it.y + it.uy * it.w;
          prev.count++;
          merged = true;
        }
      }
    }
    if (!merged) {
      runs.push({
        str: it.str,
        x: it.x,
        y: it.y,
        lastX: it.x,
        lastY: it.y,
        lastW: it.w,
        endX: it.x + it.ux * it.w,
        endY: it.y + it.uy * it.w,
        nx: it.nx,
        ny: it.ny,
        w: it.w,
        fontSize: it.fontSize,
        ux: it.ux,
        uy: it.uy,
        angle: it.angle,
        isRotated: it.isRotated,
        count: 1,
      });
    }
  }
  return runs;
}

// Extract text from a pdf.js page, separating title-block text (corners/bottom) from map text labels
export async function extractPdfTextWithLayout(pdfPage) {
  const viewport = pdfPage.getViewport({ scale: 1 });
  const textContent = await pdfPage.getTextContent();
  const pageW = Math.max(viewport.width, 1);
  const pageH = Math.max(viewport.height, 1);

  const runs = reconstructPdfTextRuns(textContent.items || [], viewport);
  const horizontalRuns = runs.filter((r) => !r.isRotated);
  const rotatedRuns = runs.filter((r) => r.isRotated && r.str.replace(/\s+/g, '').length >= 3);

  // Group horizontal runs into reading lines (y within 8 pt)
  const sorted = [...horizontalRuns].sort((a, b) => (Math.abs(a.y - b.y) > 8 ? a.y - b.y : a.x - b.x));
  const lines = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= 8) {
      last.parts.push(it.str);
      last.items.push(it);
    } else {
      lines.push({ y: it.y, ny: it.ny, nx: it.nx, parts: [it.str], items: [it] });
    }
  }

  const rotatedLines = rotatedRuns.map((r) => r.str);
  const fullText = [...lines.map((l) => l.parts.join(' ')), ...rotatedLines].join('\n');

  // Title block is typically in the bottom 28% (especially bottom-right/left) or top 12% header
  const titleLines = lines.filter((l) => l.ny >= 0.72 || l.ny <= 0.12);
  const titleBlockText = titleLines.map((l) => l.parts.join(' ')).join('\n');

  // Map labels: short text runs inside the central map area (including reconstructed rotated road names!)
  const mapLabels = runs
    .filter((it) => it.ny > 0.08 && it.ny < 0.88 && it.str.length >= 4 && it.str.length <= 45)
    .map((it) => ({ text: it.str, nx: it.nx, ny: it.ny }));

  return {
    fullText,
    titleBlockText,
    mapLabels,
    charCount: fullText.replace(/\s+/g, '').length,
    pageWidth: pageW,
    pageHeight: pageH,
  };
}

// Parse ISO 32000-2 GeoPDF /VP + /BBox + /Measure + /GPTS + /LPTS georeferencing from raw PDF bytes (if embedded)
export function extractGeoPdfFromBytes(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 64) return null;
  // Scan ASCII representation (Latin-1 preserves byte offsets without throwing on binary streams)
  const bytes = new Uint8Array(arrayBuffer);
  // Limit scan to first 2.5 MB + last 1 MB to stay fast on large orthophoto PDFs
  const decodeSlice = (start, end) => {
    let out = '';
    const chunk = 32768;
    for (let i = start; i < end; i += chunk) {
      const sub = bytes.subarray(i, Math.min(end, i + chunk));
      out += String.fromCharCode.apply(null, sub);
    }
    return out;
  };
  const head = decodeSlice(0, Math.min(bytes.length, 2500000));
  const tail = bytes.length > 2500000 ? decodeSlice(Math.max(2500000, bytes.length - 1000000), bytes.length) : '';
  const text = head + '\n' + tail;

  if (!text.includes('/GPTS') && !text.includes('/Measure')) return null;

  const gptsMatch = text.match(/\/GPTS\s*\[\s*([^\]]+)\]/);
  if (!gptsMatch) return null;
  const gNums = (gptsMatch[1].match(/-?\d+(?:\.\d+)?/g) || []).map(Number).filter(Number.isFinite);
  if (gNums.length < 6 || gNums.length % 2 !== 0) return null;

  const lptsMatch = text.match(/\/LPTS\s*\[\s*([^\]]+)\]/);
  const lNums = lptsMatch
    ? (lptsMatch[1].match(/-?\d+(?:\.\d+)?/g) || []).map(Number).filter(Number.isFinite)
    : [0, 0, 0, 1, 1, 1, 1, 0];

  // Extract Viewport /BBox [x1 y1 x2 y2] near /VP or /Viewport (defines where LPTS [0..1] sits on the PDF page)
  let bbox = null;
  const vpCtxIdx = gptsMatch.index || 0;
  const nearWindow = text.slice(Math.max(0, vpCtxIdx - 2500), Math.min(text.length, vpCtxIdx + 500));
  const bboxMatches = [...nearWindow.matchAll(/\/BBox\s*\[\s*([^\]]+)\]/g)];
  for (let i = bboxMatches.length - 1; i >= 0; i--) {
    const bNums = (bboxMatches[i][1].match(/-?\d+(?:\.\d+)?/g) || []).map(Number).filter(Number.isFinite);
    if (bNums.length === 4 && Math.abs(bNums[2] - bNums[0]) > 10 && Math.abs(bNums[3] - bNums[1]) > 10) {
      bbox = bNums;
      break;
    }
  }

  const corners = [];
  for (let i = 0; i < gNums.length; i += 2) {
    const a = gNums[i];
    const b = gNums[i + 1];
    // GeoPDF GPTS is typically [lat, lon] in WGS84 degrees, or occasionally UTM32N [E, N]
    if (a >= 54.4 && a <= 58.0 && b >= 7.8 && b <= 15.5) {
      corners.push({ lat: a, lon: b });
    } else if (b >= 54.4 && b <= 58.0 && a >= 7.8 && a <= 15.5) {
      corners.push({ lat: b, lon: a });
    } else {
      const utmPt = utm32ToLatLon(a, b) || utm32ToLatLon(b, a);
      if (utmPt) corners.push(utmPt);
    }
  }
  if (corners.length < 3) return null;

  const lpts = [];
  for (let i = 0; i < Math.min(lNums.length, corners.length * 2); i += 2) {
    lpts.push({ x: lNums[i], y: lNums[i + 1] });
  }
  if (lpts.length < 2) return null;

  const avgLat = corners.reduce((s, c) => s + c.lat, 0) / corners.length;
  const avgLon = corners.reduce((s, c) => s + c.lon, 0) / corners.length;
  return {
    isGeoPdf: true,
    corners,
    lpts,
    bbox,
    center: { lat: Number(avgLat.toFixed(6)), lon: Number(avgLon.toFixed(6)) },
  };
}

// Convert GeoPDF /LPTS + /BBox + pageViewBox [vx1, vy1, vx2, vy2] into top-down canvas normalized (nx, ny) pairs
// per ISO 32000-2 (PDF Y goes bottom-up, canvas/HTML Y goes top-down!).
export function geoPdfControlPairs(geoPdf, pageViewBox = null) {
  if (!geoPdf?.isGeoPdf || !Array.isArray(geoPdf.corners) || !Array.isArray(geoPdf.lpts)) return [];
  const n = Math.min(geoPdf.corners.length, geoPdf.lpts.length);
  if (n < 2) return [];
  const bbox = Array.isArray(geoPdf.bbox) && geoPdf.bbox.length === 4 ? geoPdf.bbox : null;
  const vb =
    Array.isArray(pageViewBox) && pageViewBox.length === 4 && pageViewBox[2] > pageViewBox[0] && pageViewBox[3] > pageViewBox[1]
      ? pageViewBox
      : null;

  const pairs = [];
  for (let i = 0; i < n; i++) {
    const { x: lx, y: ly } = geoPdf.lpts[i];
    let nx, ny;
    if (bbox && vb) {
      const px = bbox[0] + lx * (bbox[2] - bbox[0]);
      const py = bbox[1] + ly * (bbox[3] - bbox[1]);
      nx = (px - vb[0]) / (vb[2] - vb[0]);
      ny = (vb[3] - py) / (vb[3] - vb[1]);
    } else {
      nx = lx;
      ny = 1 - ly;
    }
    pairs.push({ planPt: { x: nx, y: ny }, geoPt: geoPdf.corners[i] });
  }
  return pairs;
}

// Clean classic OCR noise lines (keeps lines with real Danish letters/digits, drops pure punctuation/garbage)
export function cleanOcrText(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const t = line.replace(/[|¦~`^_*]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (t.length < 3) continue;
    const alnum = (t.match(/[A-Za-zÆØÅæøå0-9]/g) || []).length;
    if (alnum < 3 || alnum / t.length < 0.48) continue;
    // Drop lines made exclusively of 1-2 letter fragments like "a b c d"
    const realWords = t.split(/\s+/).filter((w) => /[A-Za-zÆØÅæøå0-9]{3,}/.test(w));
    if (!realWords.length) continue;
    kept.push(t);
  }
  return kept.join('\n');
}

// Crop boxes for Danish CAD/contractor title blocks (bottom-right, bottom-left, top banner)
export const TITLE_BLOCK_CROPS = [
  { name: 'bottom-right', x: 0.56, y: 0.66, w: 0.44, h: 0.34 },
  { name: 'bottom-left', x: 0.0, y: 0.66, w: 0.44, h: 0.34 },
  { name: 'top-banner', x: 0.0, y: 0.0, w: 1.0, h: 0.2 },
];

// 2x2 overlapping map tiles for rescuing small light-gray Standardkort/Geodatastyrelsen street labels
export const MAP_OCR_TILES = [
  { name: 'nw', x: 0.04, y: 0.06, w: 0.5, h: 0.45 },
  { name: 'ne', x: 0.46, y: 0.06, w: 0.5, h: 0.45 },
  { name: 'sw', x: 0.04, y: 0.47, w: 0.5, h: 0.45 },
  { name: 'se', x: 0.46, y: 0.47, w: 0.5, h: 0.45 },
];

// Mild-contrast angled tile sweep (for light-gray Standardkort town maps where white-anchored stretch darkens building footprints)
export const MAP_OCR_MILD_TILES = [
  { name: 'nw', x: 0.08, y: 0.12, w: 0.46, h: 0.38 },
  { name: 'ne', x: 0.46, y: 0.12, w: 0.46, h: 0.38 },
  { name: 'sw', x: 0.08, y: 0.44, w: 0.46, h: 0.38 },
  { name: 'se', x: 0.46, y: 0.44, w: 0.46, h: 0.38 },
];
export const MAP_OCR_MILD_ANGLES = [-20, 70];

// Diagonal rotation angles (deg) for reading tilted road labels when 0° map tiles yield < 4 streets
export const MAP_OCR_DIAGONAL_ANGLES = [-22, 22, -60, 60];
export const MAP_OCR_CENTER_CROP = { x: 0.08, y: 0.1, w: 0.84, h: 0.76 };

// Map a bbox center (rx, ry) on a rotated crop canvas back to normalized full-page (nx, ny)
export function unrotateCropPointToPage(rx, ry, { diag, sc, deg, crop, pageW, pageH }) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = (rx - diag / 2) / Math.max(sc, 1e-6);
  const dy = (ry - diag / 2) / Math.max(sc, 1e-6);
  const u = dx * cos + dy * sin;
  const v = -dx * sin + dy * cos;
  const cx = (crop.x + crop.w / 2) * pageW;
  const cy = (crop.y + crop.h / 2) * pageH;
  return {
    nx: Number(Math.max(0, Math.min(1, (cx + u) / Math.max(pageW, 1))).toFixed(5)),
    ny: Number(Math.max(0, Math.min(1, (cy + v) / Math.max(pageH, 1))).toFixed(5)),
  };
}

// White-anchored contrast stretches light-gray Danish map labels (lum 130..195) into crisp dark ink while keeping map backgrounds white
export function applyWhiteAnchoredContrast(imgData) {
  const d = imgData?.data;
  if (!d) return imgData;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = Math.max(0, Math.min(255, (lum - 222) * 3.4 + 255));
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  return imgData;
}

// Preprocess a canvas to grayscale + high contrast for better classic OCR accuracy
function makeOcrCanvas(sourceCanvas, rotationDeg = 0, cropBox = null, maxSide = 2400, { whiteAnchored = false } = {}) {
  const sx = cropBox ? Math.round(cropBox.x * sourceCanvas.width) : 0;
  const sy = cropBox ? Math.round(cropBox.y * sourceCanvas.height) : 0;
  const sw = cropBox ? Math.max(1, Math.round(cropBox.w * sourceCanvas.width)) : sourceCanvas.width;
  const sh = cropBox ? Math.max(1, Math.round(cropBox.h * sourceCanvas.height)) : sourceCanvas.height;

  const scale = Math.min(2.2, maxSide / Math.max(sw, sh, 1));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const out = document.createElement('canvas');
  const swapped = rotationDeg % 180 !== 0;
  out.width = swapped ? dh : dw;
  out.height = swapped ? dw : dh;
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);

  ctx.save();
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((rotationDeg * Math.PI) / 180);
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, out.width, out.height);
  if (whiteAnchored) {
    applyWhiteAnchoredContrast(imgData);
  } else {
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const contrasted = Math.max(0, Math.min(255, (lum - 128) * 1.45 + 128));
      d[i] = d[i + 1] = d[i + 2] = contrasted;
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return out;
}

let tesseractLoadPromise = null;
function ensureTesseractLoaded() {
  if (typeof window === 'undefined') return Promise.reject(new Error('OCR kræver browser-miljø.'));
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoadPromise) {
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TESSERACT_CDN;
      s.async = true;
      s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error('Tesseract kunne ikke initialiseres.')));
      s.onerror = () => reject(new Error('Kunne ikke hente Tesseract.js fra CDN.'));
      document.head.appendChild(s);
    });
  }
  return tesseractLoadPromise;
}

// Count unique street labels located inside the map frame (excluding bottom-right CAD title blocks, weak-suffix towns, and place hints)
export function countInMapStreetLabels(labels) {
  const names = [];
  const seen = new Set();
  for (const lb of labels || []) {
    if (!lb?.text || lb.isPlaceHint) continue;
    if (lb.nx > 0.56 && lb.ny > 0.8) continue;
    const k = String(lb.text).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    names.push(lb.text);
  }
  return countRealStreets({ streetCandidates: names });
}

const OCR_PLACE_STOP_RE =
  /^(?:papirformat|skilteplan|afmærkning|afmærkningsplan|omkørsel|omkørselsplan|spærring|spærret|arbejdsområde|arbejdskørsel|gennemkørsel|beboer|beboerkørsel|tilladt|opstilles|spærrebomme|entreprenør|signaturer|kommune|region|danmark|geodatastyrelsen|geodanmark|klimadatastyrelsen|dataforsyningen|standardkort|projekter|skilte|rediger|kontakt|hjælp|tilladelse|bilag|etape|tegning|oversigt|trafikudmelding|tidspunkt|udskrevet|målforhold|målestok|dato|indeholder|grunddata|bussen|busserne|stoppesteder|lokalbus|regionalbus|ekspresbus|bybus|powered|mapcentia)$/i;

// Extract normalized full-page (nx, ny) street-label (and horizontal rural village/town) anchors from Tesseract blocks output
export function extractOcrMapLabelsFromBlocks(blocks, tile, subWidth, subHeight, rotMeta = null) {
  if (!Array.isArray(blocks) || !subWidth || !subHeight) return [];
  const tx = tile ? tile.x : 0;
  const ty = tile ? tile.y : 0;
  const tw = tile ? tile.w : 1;
  const th = tile ? tile.h : 1;
  const seen = new Set();
  const labels = [];

  for (const blk of blocks) {
    for (const para of blk?.paragraphs || []) {
      for (const line of para?.lines || []) {
        const raw = cleanOcrText(line?.text || '');
        const bb = line?.bbox;
        if (!raw || !bb) continue;
        const rcx = (bb.x0 + bb.x1) / 2;
        const rcy = (bb.y0 + bb.y1) / 2;
        let nx, ny;
        if (rotMeta?.rotate90 && tile) {
          // +90° clockwise rotation of tile: rotated (u', v') maps back to tile (u = v', v = 1 - u')
          nx = Math.max(0, Math.min(1, tx + (rcy / subHeight) * tw));
          ny = Math.max(0, Math.min(1, ty + (1 - rcx / subWidth) * th));
        } else if (rotMeta) {
          ({ nx, ny } = unrotateCropPointToPage(rcx, rcy, rotMeta));
        } else {
          nx = Math.max(0, Math.min(1, tx + (rcx / subWidth) * tw));
          ny = Math.max(0, Math.min(1, ty + (rcy / subHeight) * th));
        }

        const parsed = parseDanishClosureText(raw);
        if (parsed.streetCandidates.length) {
          for (const st of parsed.streetCandidates.slice(0, 2)) {
            const key = st.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            labels.push({ text: st, nx: Number(nx.toFixed(5)), ny: Number(ny.toFixed(5)) });
          }
          continue;
        }

        // On 0° horizontal tiles, also capture crisp Danish village/hamlet map labels (e.g. "Gerding Huse", "Fræer", "Vester Hornum")
        // inside the map frame so 1:15000-1:25000 rural maps without street labels can still auto-georeference!
        if (!rotMeta && nx >= 0.04 && nx <= 0.85 && ny >= 0.04 && ny <= 0.84 && !(nx > 0.56 && ny > 0.78)) {
          const cleaned = raw
            .replace(/^[A-Za-z0-9]{1,2}=+\s*/, '')
            .replace(/^[^A-Za-zÆØÅæøå]+|[^A-Za-zÆØÅæøå]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          const words = cleaned.split(' ').filter(Boolean);
          if (
            cleaned.length >= 5 &&
            cleaned.length <= 26 &&
            words.length >= 1 &&
            words.length <= 2 &&
            !/\d/.test(cleaned) &&
            words.every((w) => /^[A-ZÆØÅ][a-zæøåéüö]{2,18}$/.test(w) && !OCR_PLACE_STOP_RE.test(w))
          ) {
            const key = cleaned.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              labels.push({ text: cleaned, nx: Number(nx.toFixed(5)), ny: Number(ny.toFixed(5)), isPlaceHint: true });
            }
          }
        }
      }
    }
  }
  return labels;
}

// Run local browser-side Danish OCR (Tesseract.js WASM):
// 1) High-res cropped title blocks (bottom-right, bottom-left, top banner)
// 2) Full-map sparse text OCR (PSM 11) + 90°/270° rotation fallback on sideways plans
export async function runDanishOcrOnCanvas(sourceCanvas, { onProgress, tryRotations = true } = {}) {
  const report = (msg) => {
    if (typeof onProgress === 'function') onProgress(msg);
  };
  report('Indlæser dansk OCR-motor (Tesseract.js lokalt i browseren)...');
  const Tesseract = await ensureTesseractLoaded();

  const runPass = async (canvas, label, psm = '11', withBlocks = false) => {
    const res = await Tesseract.recognize(canvas, 'dan', {
      tessedit_pageseg_mode: psm,
      logger: (m) => {
        if (m.status === 'recognizing text' && Number.isFinite(m.progress)) {
          report(`${label}: ${Math.round(m.progress * 100)} %`);
        }
      },
    });
    const text = cleanOcrText(res?.data?.text || '');
    const confidence = Number(res?.data?.confidence || 0);
    return { text, confidence, blocks: withBlocks ? res?.data?.blocks || [] : [] };
  };

  // Pass 1: High-res title blocks (where municipality, postcode, address & project title live)
  const titleParts = [];
  let bestTitleConf = 0;
  for (const crop of TITLE_BLOCK_CROPS) {
    const cropCanvas = makeOcrCanvas(sourceCanvas, 0, crop, 1800);
    const res = await runPass(cropCanvas, `Aflæser titelfelt (${crop.name})`, '6');
    if (res.text && res.confidence >= 42) {
      titleParts.push(res.text);
      if (res.confidence > bestTitleConf) bestTitleConf = res.confidence;
    }
  }

  // Pass 2: Full-page sparse text OCR (PSM 11 catches scattered map street & town labels much better than PSM 3)
  const mainCanvas = makeOcrCanvas(sourceCanvas, 0, null, 2400);
  let best = await runPass(mainCanvas, 'Kører dansk kort-OCR (0°)', '11');
  let bestRotation = 0;

  // Pass 3: Rotation fallback (90°/270°) if both title blocks and full page had low confidence
  if (tryRotations && bestTitleConf < 55 && (best.confidence < 48 || best.text.replace(/\s+/g, '').length < 30)) {
    for (const deg of [90, 270]) {
      const rotCanvas = makeOcrCanvas(sourceCanvas, deg, null, 2200);
      const cand = await runPass(rotCanvas, `Prøver dansk kort-OCR (${deg}°)`, '11');
      if (cand.confidence > best.confidence + 6 || cand.text.length > best.text.length * 1.5) {
        best = cand;
        bestRotation = deg;
      }
    }
  }

  let combined = [...titleParts, best.text].filter(Boolean).join('\n');

  // Pass 4: Tiled high-contrast + diagonal map OCR when standard passes found no coords/junctions/house-range
  // (rescues light-gray Standardkort & angled rural road labels needed for cross-streets & auto-georeferencing)
  const prelim = parseDanishClosureText(combined);
  const hasConfirmedPc = Boolean(prelim.postcode && prelim.postcodes?.[0]?.city);
  const ocrMapLabels = [];
  if (!prelim.coords && !prelim.houseNumberRange && !prelim.betweenStreets && !prelim.junctions.length && (countRealStreets(prelim) < 3 || !hasConfirmedPc)) {
    const tileParts = [];
    const uniqueSoFar = new Set();
    const pushLabels = (lbs) => {
      for (const lb of lbs || []) {
        const k = lb.text.toLowerCase();
        if (!uniqueSoFar.has(k)) {
          uniqueSoFar.add(k);
          ocrMapLabels.push(lb);
        }
      }
    };
    for (const tile of MAP_OCR_TILES) {
      const tileCanvas = makeOcrCanvas(sourceCanvas, 0, tile, 1800, { whiteAnchored: true });
      const res = await runPass(tileCanvas, `Aflæser kortudsnit (${tile.name})`, '11', true);
      if (res.text) tileParts.push(res.text);
      if (res.blocks?.length) {
        pushLabels(extractOcrMapLabelsFromBlocks(res.blocks, tile, tileCanvas.width, tileCanvas.height));
      }
    }
    if (tileParts.length) {
      combined = [combined, ...tileParts].filter(Boolean).join('\n');
    }
    // Pass 4a-vert: +90° vertical tile sweep when 0° tiles yielded < 4 real in-map street labels
    // (rescues north-south Danish road labels printed bottom-to-top, e.g. Bolleskovvej, Ulvebakkevej)
    if (countInMapStreetLabels(ocrMapLabels) < 4) {
      const vParts = [];
      for (const tile of MAP_OCR_TILES) {
        const tileCanvas = makeOcrCanvas(sourceCanvas, 90, tile, 1800, { whiteAnchored: true });
        const res = await runPass(tileCanvas, `Aflæser lodrette vejnavne (${tile.name})`, '11', true);
        if (res.text) vParts.push(res.text);
        if (res.blocks?.length) {
          pushLabels(extractOcrMapLabelsFromBlocks(res.blocks, tile, tileCanvas.width, tileCanvas.height, { rotate90: true }));
        }
      }
      if (vParts.length) combined = [combined, ...vParts].filter(Boolean).join('\n');
    }
    // Pass 4b: Diagonal road-label sweep when 0° + 90° tiles still yielded < 4 real in-map street labels
    if (countInMapStreetLabels(ocrMapLabels) < 4) {
      const crop = MAP_OCR_CENTER_CROP;
      const sx = Math.round(crop.x * sourceCanvas.width);
      const sy = Math.round(crop.y * sourceCanvas.height);
      const sw = Math.max(1, Math.round(crop.w * sourceCanvas.width));
      const sh = Math.max(1, Math.round(crop.h * sourceCanvas.height));
      const sc = Math.min(1.1, 2100 / Math.max(sw, sh, 1));
      const diag = Math.max(1, Math.round(Math.hypot(sw, sh) * sc));
      for (const deg of MAP_OCR_DIAGONAL_ANGLES) {
        const sub = document.createElement('canvas');
        sub.width = diag;
        sub.height = diag;
        const sctx = sub.getContext('2d');
        sctx.fillStyle = '#ffffff';
        sctx.fillRect(0, 0, diag, diag);
        sctx.translate(diag / 2, diag / 2);
        sctx.rotate((deg * Math.PI) / 180);
        sctx.drawImage(sourceCanvas, sx, sy, sw, sh, (-sw * sc) / 2, (-sh * sc) / 2, sw * sc, sh * sc);
        const id = sctx.getImageData(0, 0, diag, diag);
        applyWhiteAnchoredContrast(id);
        sctx.putImageData(id, 0, 0);
        const res = await runPass(sub, `Aflæser skrå vejnavne (${deg}°)`, '11', true);
        if (res.text) combined = [combined, res.text].filter(Boolean).join('\n');
        const rotMeta = { diag, sc, deg, crop, pageW: sourceCanvas.width, pageH: sourceCanvas.height };
        pushLabels(extractOcrMapLabelsFromBlocks(res.blocks || [], null, diag, diag, rotMeta));
      }
    }
    // Pass 4c: Mild-contrast angled 2x2 tiles when still < 4 real in-map street labels (rescues dense town maps with gray building footprints)
    if (countInMapStreetLabels(ocrMapLabels) < 4) {
      for (const deg of MAP_OCR_MILD_ANGLES) {
        for (const tile of MAP_OCR_MILD_TILES) {
          const sx = Math.round(tile.x * sourceCanvas.width);
          const sy = Math.round(tile.y * sourceCanvas.height);
          const sw = Math.max(1, Math.round(tile.w * sourceCanvas.width));
          const sh = Math.max(1, Math.round(tile.h * sourceCanvas.height));
          const sc = Math.min(2.0, 1800 / Math.max(sw, sh, 1));
          const diag = Math.max(1, Math.round(Math.hypot(sw, sh) * sc));
          const sub = document.createElement('canvas');
          sub.width = diag;
          sub.height = diag;
          const sctx = sub.getContext('2d');
          sctx.fillStyle = '#ffffff';
          sctx.fillRect(0, 0, diag, diag);
          sctx.translate(diag / 2, diag / 2);
          sctx.rotate((deg * Math.PI) / 180);
          sctx.drawImage(sourceCanvas, sx, sy, sw, sh, (-sw * sc) / 2, (-sh * sc) / 2, sw * sc, sh * sc);
          const id = sctx.getImageData(0, 0, diag, diag);
          const d = id.data;
          for (let i = 0; i < d.length; i += 4) {
            const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            const v = Math.max(0, Math.min(255, (lum - 128) * 1.6 + 128));
            d[i] = d[i + 1] = d[i + 2] = v;
          }
          sctx.putImageData(id, 0, 0);
          const res = await runPass(sub, `Aflæser skrå bykort (${deg}° ${tile.name})`, '11', true);
          if (res.text) combined = [combined, res.text].filter(Boolean).join('\n');
          const rotMeta = { diag, sc, deg, crop: tile, pageW: sourceCanvas.width, pageH: sourceCanvas.height };
          pushLabels(extractOcrMapLabelsFromBlocks(res.blocks || [], null, diag, diag, rotMeta));
        }
      }
    }
  }

  return {
    text: combined,
    titleText: titleParts.join('\n'),
    mapLabels: ocrMapLabels,
    confidence: Math.round(Math.max(best.confidence, bestTitleConf)),
    rotationDeg: bestRotation,
  };
}
