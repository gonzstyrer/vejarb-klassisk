// PDF-tekst med layout/titelblok, GeoPDF-detektion og lokal dansk OCR (Tesseract.js) — 100 % uden AI

import { utm32ToLatLon } from './dk-parser.js';

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

// Extract text from a pdf.js page, separating title-block text (corners/bottom) from map text labels
export async function extractPdfTextWithLayout(pdfPage) {
  const viewport = pdfPage.getViewport({ scale: 1 });
  const textContent = await pdfPage.getTextContent();
  const pageW = Math.max(viewport.width, 1);
  const pageH = Math.max(viewport.height, 1);

  const items = [];
  for (const it of textContent.items || []) {
    const str = String(it.str || '').trim();
    if (!str) continue;
    const tx = it.transform || [1, 0, 0, 1, 0, 0];
    const [vx, vy] = viewport.convertToViewportPoint(tx[4], tx[5]);
    const nx = Math.max(0, Math.min(1, vx / pageW));
    const ny = Math.max(0, Math.min(1, vy / pageH));
    items.push({ str, x: vx, y: vy, nx, ny, w: Math.abs(it.width || 0) });
  }

  // Group into reading lines (y within 8 pt)
  const sorted = [...items].sort((a, b) => (Math.abs(a.y - b.y) > 8 ? a.y - b.y : a.x - b.x));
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

  const fullText = lines.map((l) => l.parts.join(' ')).join('\n');

  // Title block is typically in the bottom 28% (especially bottom-right/left) or top 12% header
  const titleLines = lines.filter((l) => l.ny >= 0.72 || l.ny <= 0.12);
  const titleBlockText = titleLines.map((l) => l.parts.join(' ')).join('\n');

  // Map labels: short text items inside the central map area (possible street names with exact positions)
  const mapLabels = items
    .filter((it) => it.ny > 0.08 && it.ny < 0.88 && it.str.length >= 4 && it.str.length <= 40)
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

// Parse ISO 32000-2 GeoPDF /VP + /Measure + /GPTS + /LPTS georeferencing from raw PDF bytes (if embedded)
export function extractGeoPdfFromBytes(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 64) return null;
  // Scan ASCII representation (Latin-1 preserves byte offsets without throwing on binary streams)
  const bytes = new Uint8Array(arrayBuffer);
  // Limit scan to first 3 MB + last 1 MB to stay fast on large orthophoto PDFs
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
    center: { lat: Number(avgLat.toFixed(6)), lon: Number(avgLon.toFixed(6)) },
  };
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

// Preprocess a canvas to grayscale + high contrast for better classic OCR accuracy
function makeOcrCanvas(sourceCanvas, rotationDeg = 0, cropBox = null, maxSide = 2400) {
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
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const contrasted = Math.max(0, Math.min(255, (lum - 128) * 1.45 + 128));
    d[i] = d[i + 1] = d[i + 2] = contrasted;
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

// Run local browser-side Danish OCR (Tesseract.js WASM):
// 1) High-res cropped title blocks (bottom-right, bottom-left, top banner)
// 2) Full-map sparse text OCR (PSM 11) + 90°/270° rotation fallback on sideways plans
export async function runDanishOcrOnCanvas(sourceCanvas, { onProgress, tryRotations = true } = {}) {
  const report = (msg) => {
    if (typeof onProgress === 'function') onProgress(msg);
  };
  report('Indlæser dansk OCR-motor (Tesseract.js lokalt i browseren)...');
  const Tesseract = await ensureTesseractLoaded();

  const runPass = async (canvas, label, psm = '11') => {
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
    return { text, confidence };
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

  const combined = [...titleParts, best.text].filter(Boolean).join('\n');
  return {
    text: combined,
    titleText: titleParts.join('\n'),
    confidence: Math.round(Math.max(best.confidence, bestTitleConf)),
    rotationDeg: bestRotation,
  };
}
