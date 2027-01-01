#!/usr/bin/env node
// Lokal CLI-selvtest for vejarb-klassisk mod brugerens egne PDF'er + rettelser.json i benchmark/ (100 % uden AI)
// Brug:
//   npm run selftest            (fuld test med PDF-tekst, vektorer og OpenStreetMap-opslag)
//   npm run selftest:fast       (lynhurtig offline parser- og PDF-test uden netværk)
//   npm run selftest:ocr        (inkl. lokal dansk Tesseract OCR på billed-PDF'er)
//   node tests/selftest.mjs --cv --filter Gislum --limit 5

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  parseDanishClosureText,
  countRealStreets,
  boostStreetsNearCvClosure,
  resolveClosureWithOpenGeo,
  findAnchorPairsFromPdfLabels,
  snapCoordToNamedRoadOsm,
  setGeoCacheHooks,
  isPointInRegion,
  getGeocodeHealth,
} from '../dk-parser.js';
import {
  extractPdfTextWithLayout,
  extractGeoPdfFromBytes,
  geoPdfControlPairs,
  cleanOcrText,
  TITLE_BLOCK_CROPS,
  MAP_OCR_TILES,
  MAP_OCR_DIAGONAL_ANGLES,
  MAP_OCR_CENTER_CROP,
  MAP_OCR_MILD_TILES,
  MAP_OCR_MILD_ANGLES,
  applyWhiteAnchoredContrast,
  countInMapStreetLabels,
  extractOcrMapLabelsFromBlocks,
} from '../doc-extract.js';
import {
  computeHelmertTransform,
  computeAffineTransform,
  planToLatLon,
  selectBestAutoTransform,
  projectClosureThroughTransform,
} from '../geo-overlay.js';
import { extractPdfRedVectorPaths, detectClosureFeaturesFromImageData } from '../cv-detect.js';
import {
  normalizeCaseRecord,
  matchFileForCase,
  evaluateCaseResult,
  diffReports,
  formatMarkdownReport,
} from './selftest-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const BENCH_DIR = path.join(ROOT, 'benchmark');

const args = process.argv.slice(2);
const OFFLINE = args.includes('--offline');
const USE_OCR = args.includes('--ocr');
const USE_CV = args.includes('--cv') || USE_OCR;
const filterIdx = args.indexOf('--filter');
const FILTER = filterIdx >= 0 ? String(args[filterIdx + 1] || '').toLowerCase() : '';
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? Math.max(1, Number(args[limitIdx + 1]) || 999) : 999;
const regionIdx = args.indexOf('--region');
const REGION = regionIdx >= 0 ? String(args[regionIdx + 1] || 'nordjylland').toLowerCase() : 'nordjylland';
const splitIdx = args.indexOf('--split');
const SPLIT = splitIdx >= 0 ? String(args[splitIdx + 1] || 'all').toLowerCase() : 'all';
const SUMMARY_ONLY = args.includes('--summary-only');
const OCR_CACHE_VERSION = 'ocr_v2';

function collectFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function loadBenchmarkCases() {
  if (!fs.existsSync(BENCH_DIR)) {
    throw new Error(`Mappen "${BENCH_DIR}" findes ikke endnu. Læg rettelser.json + PDF'er i benchmark/ og prøv igen.`);
  }
  const allFiles = collectFilesRecursive(BENCH_DIR);
  const jsonFiles = allFiles.filter(
    (f) => f.toLowerCase().endsWith('.json') && !path.basename(f).startsWith('last-report')
  );
  const planFiles = allFiles.filter((f) => /\.(?:pdf|png|jpe?g|webp)$/i.test(f));

  const byId = new Map();
  let idx = 0;
  for (const jf of jsonFiles) {
    try {
      const raw = JSON.parse(fs.readFileSync(jf, 'utf8'));
      const list = Array.isArray(raw?.corrections) ? raw.corrections : Array.isArray(raw) ? raw : [];
      for (const item of list) {
        const rec = normalizeCaseRecord(item, idx++);
        byId.set(rec.id, rec);
      }
    } catch (err) {
      console.warn(`Kunne ikke læse ${path.basename(jf)}: ${err.message}`);
    }
  }
  return { cases: [...byId.values()], planFiles };
}

let napiCanvasMod = null;
let tesseractWorker = null;
let ocrCache = {};
let ocrCacheDirty = false;
const OCR_CACHE_PATH = path.join(BENCH_DIR, 'ocr-cache.json');

async function renderPdfPageToCanvas(page, maxSide = 2600) {
  if (!napiCanvasMod) napiCanvasMod = await import('@napi-rs/canvas');
  const { createCanvas } = napiCanvasMod;
  const baseVp = page.getViewport({ scale: 1 });
  const scale = Math.min(3.4, maxSide / Math.max(baseVp.width, baseVp.height, 1));
  const vp = page.getViewport({ scale });
  const canvas = createCanvas(Math.max(1, Math.round(vp.width)), Math.max(1, Math.round(vp.height)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return { canvas, ctx };
}

function makeNodeOcrSubCanvas(sourceCanvas, rotationDeg = 0, cropBox = null, maxSide = 2000, { whiteAnchored = false } = {}) {
  const { createCanvas } = napiCanvasMod;
  const sx = cropBox ? Math.round(cropBox.x * sourceCanvas.width) : 0;
  const sy = cropBox ? Math.round(cropBox.y * sourceCanvas.height) : 0;
  const sw = cropBox ? Math.max(1, Math.round(cropBox.w * sourceCanvas.width)) : sourceCanvas.width;
  const sh = cropBox ? Math.max(1, Math.round(cropBox.h * sourceCanvas.height)) : sourceCanvas.height;
  const scale = Math.min(2.2, maxSide / Math.max(sw, sh, 1));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  const swapped = rotationDeg % 180 !== 0;
  const out = createCanvas(swapped ? dh : dw, swapped ? dw : dh);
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
      const c = Math.max(0, Math.min(255, (lum - 128) * 1.45 + 128));
      d[i] = d[i + 1] = d[i + 2] = c;
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return out;
}

async function runNodeTiledMapOcr(page, cacheKey = '') {
  if (cacheKey && Object.prototype.hasOwnProperty.call(ocrCache, cacheKey)) {
    return ocrCache[cacheKey];
  }
  if (!tesseractWorker) {
    const { createWorker } = await import('tesseract.js');
    tesseractWorker = await createWorker('dan');
  }
  const { canvas } = await renderPdfPageToCanvas(page, 3200);
  await tesseractWorker.setParameters({ tessedit_pageseg_mode: '11' });
  const parts = [];
  const mapLabels = [];
  const seenLabel = new Set();
  for (const tile of MAP_OCR_TILES) {
    const sub = makeNodeOcrSubCanvas(canvas, 0, tile, 1800, { whiteAnchored: true });
    const res = await tesseractWorker.recognize(sub.toBuffer('image/png'), {}, { blocks: true });
    const txt = cleanOcrText(res?.data?.text || '');
    if (txt) parts.push(txt);
    for (const lb of extractOcrMapLabelsFromBlocks(res?.data?.blocks || [], tile, sub.width, sub.height)) {
      const k = lb.text.toLowerCase();
      if (!seenLabel.has(k)) {
        seenLabel.add(k);
        mapLabels.push(lb);
      }
    }
  }
  // Pass 4a-vert: +90° vertical tile sweep when 0° tiles yielded < 4 real in-map street labels
  if (countInMapStreetLabels(mapLabels) < 4) {
    for (const tile of MAP_OCR_TILES) {
      const sub = makeNodeOcrSubCanvas(canvas, 90, tile, 1800, { whiteAnchored: true });
      const res = await tesseractWorker.recognize(sub.toBuffer('image/png'), {}, { blocks: true });
      const txt = cleanOcrText(res?.data?.text || '');
      if (txt) parts.push(txt);
      for (const lb of extractOcrMapLabelsFromBlocks(res?.data?.blocks || [], tile, sub.width, sub.height, { rotate90: true })) {
        const k = lb.text.toLowerCase();
        if (!seenLabel.has(k)) {
          seenLabel.add(k);
          mapLabels.push(lb);
        }
      }
    }
  }
  // Pass 4b: Diagonal road-label sweep when 0° + 90° tiles still yielded < 4 real in-map street labels
  if (countInMapStreetLabels(mapLabels) < 4) {
    const { createCanvas } = napiCanvasMod;
    const crop = MAP_OCR_CENTER_CROP;
    const sx = Math.round(crop.x * canvas.width);
    const sy = Math.round(crop.y * canvas.height);
    const sw = Math.max(1, Math.round(crop.w * canvas.width));
    const sh = Math.max(1, Math.round(crop.h * canvas.height));
    const sc = Math.min(1.1, 2100 / Math.max(sw, sh, 1));
    const diag = Math.max(1, Math.round(Math.hypot(sw, sh) * sc));
    for (const deg of MAP_OCR_DIAGONAL_ANGLES) {
      const sub = createCanvas(diag, diag);
      const sctx = sub.getContext('2d');
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, diag, diag);
      sctx.translate(diag / 2, diag / 2);
      sctx.rotate((deg * Math.PI) / 180);
      sctx.drawImage(canvas, sx, sy, sw, sh, (-sw * sc) / 2, (-sh * sc) / 2, sw * sc, sh * sc);
      const id = sctx.getImageData(0, 0, diag, diag);
      applyWhiteAnchoredContrast(id);
      sctx.putImageData(id, 0, 0);
      const res = await tesseractWorker.recognize(sub.toBuffer('image/png'), {}, { blocks: true });
      const txt = cleanOcrText(res?.data?.text || '');
      if (txt) parts.push(txt);
      const rotMeta = { diag, sc, deg, crop, pageW: canvas.width, pageH: canvas.height };
      for (const lb of extractOcrMapLabelsFromBlocks(res?.data?.blocks || [], null, diag, diag, rotMeta)) {
        const k = lb.text.toLowerCase();
        if (!seenLabel.has(k)) {
          seenLabel.add(k);
          mapLabels.push(lb);
        }
      }
    }
  }
  // Pass 4c: Mild-contrast angled 2x2 tiles when still < 4 real in-map street labels (rescues town maps with gray buildings)
  if (countInMapStreetLabels(mapLabels) < 4) {
    const { createCanvas } = napiCanvasMod;
    for (const deg of MAP_OCR_MILD_ANGLES) {
      for (const tile of MAP_OCR_MILD_TILES) {
        const sx = Math.round(tile.x * canvas.width);
        const sy = Math.round(tile.y * canvas.height);
        const sw = Math.max(1, Math.round(tile.w * canvas.width));
        const sh = Math.max(1, Math.round(tile.h * canvas.height));
        const sc = Math.min(2.0, 1800 / Math.max(sw, sh, 1));
        const diag = Math.max(1, Math.round(Math.hypot(sw, sh) * sc));
        const sub = createCanvas(diag, diag);
        const sctx = sub.getContext('2d');
        sctx.fillStyle = '#ffffff';
        sctx.fillRect(0, 0, diag, diag);
        sctx.translate(diag / 2, diag / 2);
        sctx.rotate((deg * Math.PI) / 180);
        sctx.drawImage(canvas, sx, sy, sw, sh, (-sw * sc) / 2, (-sh * sc) / 2, sw * sc, sh * sc);
        const id = sctx.getImageData(0, 0, diag, diag);
        const d = id.data;
        for (let i = 0; i < d.length; i += 4) {
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const v = Math.max(0, Math.min(255, (lum - 128) * 1.6 + 128));
          d[i] = d[i + 1] = d[i + 2] = v;
        }
        sctx.putImageData(id, 0, 0);
        const res = await tesseractWorker.recognize(sub.toBuffer('image/png'), {}, { blocks: true });
        const txt = cleanOcrText(res?.data?.text || '');
        if (txt) parts.push(txt);
        const rotMeta = { diag, sc, deg, crop: tile, pageW: canvas.width, pageH: canvas.height };
        for (const lb of extractOcrMapLabelsFromBlocks(res?.data?.blocks || [], null, diag, diag, rotMeta)) {
          const k = lb.text.toLowerCase();
          if (!seenLabel.has(k)) {
            seenLabel.add(k);
            mapLabels.push(lb);
          }
        }
      }
    }
  }
  const out = { text: parts.join('\n'), mapLabels };
  if (cacheKey) {
    ocrCache[cacheKey] = out;
    ocrCacheDirty = true;
  }
  return out;
}

async function runNodeDanishOcr(canvas, cacheKey = '') {
  if (cacheKey && Object.prototype.hasOwnProperty.call(ocrCache, cacheKey)) {
    return ocrCache[cacheKey];
  }
  if (!tesseractWorker) {
    const { createWorker } = await import('tesseract.js');
    tesseractWorker = await createWorker('dan');
  }
  const recognizeWithPsm = async (subCanvas, psm) => {
    await tesseractWorker.setParameters({ tessedit_pageseg_mode: psm });
    const res = await tesseractWorker.recognize(subCanvas.toBuffer('image/png'));
    return {
      text: cleanOcrText(res?.data?.text || ''),
      confidence: Math.round(Number(res?.data?.confidence || 0)),
    };
  };

  // 1) High-res cropped title blocks (bottom-right, bottom-left, top banner)
  const titleParts = [];
  let bestTitleConf = 0;
  for (const crop of TITLE_BLOCK_CROPS) {
    const sub = makeNodeOcrSubCanvas(canvas, 0, crop, 1800);
    const r = await recognizeWithPsm(sub, '6');
    if (r.text && r.confidence >= 42) {
      titleParts.push(r.text);
      if (r.confidence > bestTitleConf) bestTitleConf = r.confidence;
    }
  }

  // 2) Full-map sparse text OCR (PSM 11)
  const fullSub = makeNodeOcrSubCanvas(canvas, 0, null, 2400);
  let best = await recognizeWithPsm(fullSub, '11');

  // 3) Rotation fallback (90°/270°) on sideways plans when title blocks + full page are weak
  if (bestTitleConf < 55 && (best.confidence < 48 || best.text.replace(/\s+/g, '').length < 30)) {
    for (const deg of [90, 270]) {
      const rotSub = makeNodeOcrSubCanvas(canvas, deg, null, 2000);
      const cand = await recognizeWithPsm(rotSub, '11');
      if (cand.confidence > best.confidence + 6 || cand.text.length > best.text.length * 1.5) {
        best = cand;
      }
    }
  }

  const out = {
    text: [...titleParts, best.text].filter(Boolean).join('\n'),
    titleText: titleParts.join('\n'),
    confidence: Math.max(best.confidence, bestTitleConf),
  };
  if (cacheKey) {
    ocrCache[cacheKey] = out;
    ocrCacheDirty = true;
  }
  return out;
}

async function runSingleCase(rec, matchedFile) {
  const t0 = Date.now();
  const pred = {
    matchedFile: matchedFile ? path.basename(matchedFile) : '',
    pdfChars: 0,
    usedOcr: false,
    vectorRedCount: 0,
    pixelRedCount: 0,
    o45Count: 0,
    yellowSignCount: 0,
    center: null,
    autoSegments: [],
    autoOverlayLabel: '',
    method: '',
    primaryStreet: '',
    postcode: '',
    city: '',
    municipality: '',
    durationMs: 0,
  };

  if (!matchedFile) {
    pred.durationMs = Date.now() - t0;
    return evaluateCaseResult(rec, pred);
  }

  let textInfo = { fullText: '', titleBlockText: '', mapLabels: [], charCount: 0 };
  let geoPdf = null;
  let ocrText = '';
  let ocrMapLabels = [];
  let redVectors = [];
  let cachedCv = null;
  let pdf = null;
  let loadingTask = null;
  let page = null;

  try {
    if (matchedFile.toLowerCase().endsWith('.pdf')) {
      const rawBuf = fs.readFileSync(matchedFile);
      const arrayBuf = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
      geoPdf = extractGeoPdfFromBytes(arrayBuf);

      loadingTask = pdfjsLib.getDocument({
        data: new Uint8Array(rawBuf),
        verbosity: pdfjsLib.VerbosityLevel.ERRORS,
        useSystemFonts: true,
      });
      pdf = await loadingTask.promise;
      page = await pdf.getPage(1);
      textInfo = await extractPdfTextWithLayout(page);
      pred.pdfChars = textInfo.charCount;

      try {
        redVectors = await extractPdfRedVectorPaths(page, pdfjsLib);
        pred.vectorRedCount = redVectors.length;
      } catch {}

      const prelimParsed = parseDanishClosureText(
        [textInfo.titleBlockText, textInfo.fullText].filter(Boolean).join('\n'),
        rec.fileName
      );
      const hasExplicitPlaces = Boolean(prelimParsed.betweenPlaces && textInfo.charCount >= 80);
      const needsMapOcr =
        !hasExplicitPlaces &&
        (textInfo.charCount < 30 || (!prelimParsed.postcode && prelimParsed.streetCandidates.length < 2));

      const stat = fs.statSync(matchedFile);
      const ocrKey = `${OCR_CACHE_VERSION}|${path.basename(matchedFile)}|${stat.size}`;
      const hasCachedOcr = Object.prototype.hasOwnProperty.call(ocrCache, ocrKey);

      if (USE_OCR && needsMapOcr && hasCachedOcr && !USE_CV) {
        ocrText = ocrCache[ocrKey].text;
        pred.usedOcr = true;
      } else if (USE_CV || (USE_OCR && needsMapOcr)) {
        try {
          const { canvas, ctx } = await renderPdfPageToCanvas(page);
          if (USE_CV) {
            cachedCv = detectClosureFeaturesFromImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
            pred.pixelRedCount = cachedCv.redSegments.length;
            pred.o45Count = cachedCv.o45Candidates.length;
            pred.yellowSignCount = (cachedCv.yellowSigns || []).length;
          }
          if (USE_OCR && needsMapOcr) {
            const ocr = await runNodeDanishOcr(canvas, ocrKey);
            ocrText = ocr.text;
            pred.usedOcr = true;
          }
        } catch {}
      }

      // Pass 4: Tiled high-contrast + diagonal map OCR when standard OCR still found no coords/junctions/house-range
      // and < 3 streets without a confirmed city-paired postcode (unverified OCR digits like "3230" must not block Pass 4!)
      if (USE_OCR && needsMapOcr && !geoPdf?.isGeoPdf) {
        const afterStd = parseDanishClosureText(
          [textInfo.titleBlockText, textInfo.fullText, ocrText].filter(Boolean).join('\n'),
          rec.fileName
        );
        const hasConfirmedPc = Boolean(
          afterStd.postcode && (afterStd.postcodes?.[0]?.city || afterStd.fileNameHints?.postcodes?.length)
        );
        if (
          !afterStd.coords &&
          !afterStd.houseNumberRange &&
          !afterStd.betweenStreets &&
          !afterStd.junctions.length &&
          (!afterStd.primaryStreet || (countRealStreets(afterStd) < 3 && !hasConfirmedPc))
        ) {
          try {
            const tileKey = `ocr_tiles_v6|${path.basename(matchedFile)}|${stat.size}`;
            const tileOcr = await runNodeTiledMapOcr(page, tileKey);
            if (tileOcr?.text) {
              ocrText = [ocrText, tileOcr.text].filter(Boolean).join('\n');
              pred.usedOcr = true;
            }
            if (Array.isArray(tileOcr?.mapLabels)) {
              ocrMapLabels = tileOcr.mapLabels;
            }
          } catch {}
        }
      }
    }

    const combinedText = [textInfo.titleBlockText, textInfo.fullText, ocrText].filter(Boolean).join('\n');
    let parsed = parseDanishClosureText(combinedText, rec.fileName);
    const allMapLabels = [...(textInfo.mapLabels || []), ...ocrMapLabels];

    const ensureCvForProjection = async () => {
      if (!cachedCv && page) {
        try {
          const { canvas, ctx } = await renderPdfPageToCanvas(page, 2200);
          cachedCv = detectClosureFeaturesFromImageData(ctx.getImageData(0, 0, canvas.width, canvas.height));
          pred.pixelRedCount = cachedCv.redSegments.length;
          pred.o45Count = cachedCv.o45Candidates.length;
          pred.yellowSignCount = (cachedCv.yellowSigns || []).length;
        } catch {}
      }
      return {
        redVectors,
        redSegments: cachedCv?.redSegments || [],
        o45Candidates: cachedCv?.o45Candidates || [],
        yellowSigns: cachedCv?.yellowSigns || [],
      };
    };

    // On unlabelled scanned maps (no filename street / coords / junctions) with 2+ candidates and positioned map labels,
    // promote any street label directly adjacent to the CV-detected red closure line!
    if (
      !parsed.fileNameHints?.streets?.length &&
      !parsed.coords &&
      !parsed.junctions?.length &&
      parsed.streetCandidates.length >= 2 &&
      allMapLabels.length >= 1 &&
      page
    ) {
      const cvPre = await ensureCvForProjection();
      parsed = boostStreetsNearCvClosure(parsed, allMapLabels, cvPre);
    }

    pred.primaryStreet = parsed.primaryStreet;
    pred.postcode = parsed.postcode;
    pred.city = parsed.city;
    pred.municipality = parsed.municipality;

    let geoTf = null;
    let geoCenter = null;
    const pageAspect =
      textInfo.pageWidth && textInfo.pageHeight ? textInfo.pageWidth / textInfo.pageHeight : 1;
    if (geoPdf?.isGeoPdf && page) {
      const pairs = geoPdfControlPairs(geoPdf, page.view);
      if (pairs.length >= 2) {
        geoTf =
          pairs.length >= 3
            ? computeAffineTransform(pairs)
            : computeHelmertTransform(pairs[0].planPt, pairs[1].planPt, pairs[0].geoPt, pairs[1].geoPt, { aspect: pageAspect });
        if (geoTf) {
          geoCenter = planToLatLon(geoTf, 0.5, 0.5) || geoPdf.center;
        }
      }
    }

    if (!OFFLINE) {
      const resolved = await resolveClosureWithOpenGeo(parsed, { regionId: REGION, geoAnchor: geoCenter });
      pred.method = resolved.method;
      pred.primaryStreet = resolved.primaryStreet || pred.primaryStreet;
      pred.postcode = resolved.postcode;
      pred.city = resolved.city || pred.city;
      pred.municipality = resolved.municipality;
      pred.center = resolved.center;
      if (Array.isArray(resolved.endpoints) && resolved.endpoints.length >= 2) {
        pred.autoSegments = [resolved.endpoints];
      }

      const applyProjectedCv = async (proj, labelSuffix, { maxSnapDistM = 260, requireSnapIfFar = false, requireSnap = false } = {}) => {
        if (!proj?.center) return false;
        const roadCands = [resolved.primaryStreet, ...(parsed.streetCandidates || [])].filter(Boolean);
        const snapped = roadCands.length
          ? await snapCoordToNamedRoadOsm(proj.center, roadCands, Math.max(180, maxSnapDistM + 60), { maxSnapM: maxSnapDistM })
          : null;
        if (snapped && snapped.distFromCoordM <= maxSnapDistM) {
          pred.center = { lat: snapped.lat, lon: snapped.lon };
          pred.autoSegments =
            Array.isArray(snapped.segment) && snapped.segment.length >= 2
              ? [snapped.segment]
              : proj.segments || [];
          pred.method = `${pred.method || 'OSM'} + ${labelSuffix}-vejsnap`;
          return true;
        }
        if (requireSnap) return false;
        // Guard: never let a coarse unsnapped Auto-overlay drag an explicitly named filename road > 650 m off-road!
        if (requireSnapIfFar && resolved.center && parsed.fileNameHints?.streets?.length) {
          const dLat = (proj.center.lat - resolved.center.lat) * 111320;
          const dLon = (proj.center.lon - resolved.center.lon) * 111320 * Math.cos((resolved.center.lat * Math.PI) / 180);
          if (Math.hypot(dLat, dLon) > 650) return false;
        }
        pred.center = proj.center;
        if (proj.segments?.length) pred.autoSegments = proj.segments;
        pred.method = `${pred.method || 'OSM'} + ${labelSuffix}`;
        return true;
      };

      if (geoTf) {
        pred.autoOverlayLabel = 'GeoPDF';
        const cvFeats = await ensureCvForProjection();
        const proj = projectClosureThroughTransform(geoTf, cvFeats, { anchorCenter: geoCenter || resolved.center });
        if (!(await applyProjectedCv(proj, 'GeoPDF-CV', { maxSnapDistM: 90 })) && !resolved.center && geoCenter) {
          pred.center = geoCenter;
          pred.method = pred.method ? `${pred.method} + GeoPDF` : 'Automatisk GeoPDF';
        }
      } else if (allMapLabels.length >= 2 && resolved.center) {
        try {
          const matched = await findAnchorPairsFromPdfLabels(allMapLabels, resolved.center, {
            municipality: resolved.municipality,
            postcode: resolved.postcode,
          });
          const autoTf = selectBestAutoTransform(matched, { aspect: pageAspect });
          if (autoTf) {
            pred.autoOverlayLabel = autoTf.matchedPair.join(' + ');
            // When 3+ map labels verify the overlay geometry (or 2 distinct settlements form a near-north-up rural overlay),
            // project CV-detected red lines / O45 barriers through Helmert:
            // - Always refine non-high-confidence matches (2-settlement overlays require clean road snap!)
            // - Also refine implicit map-OCR 'OpenStreetMap kort-tværveje' with clean road snap!
            const isImplicitCross = resolved.method === 'OpenStreetMap kort-tværveje';
            const isNorthUpPlacePair = Boolean(
              autoTf.isPlacePair && (autoTf.rotationDeg <= 12 || autoTf.rotationDeg >= 348)
            );
            const canProjectOverlay =
              (autoTf.verifiedInliers >= 1 && (resolved.confidence !== 'high' || isImplicitCross)) ||
              (isNorthUpPlacePair && resolved.confidence !== 'high');
            if (canProjectOverlay) {
              const cvFeats = await ensureCvForProjection();
              const proj = projectClosureThroughTransform(autoTf, cvFeats, { anchorCenter: resolved.center });
              // Coarse rural overlays (scale > 4 km) have ~250-400 m midpoint drift -> allow wider snap onto the plan's primary road
              const snapDist = autoTf.scaleMPerUnit > 4000 ? 480 : 260;
              await applyProjectedCv(proj, 'Auto-overlay CV', {
                maxSnapDistM: snapDist,
                requireSnapIfFar: true,
                requireSnap: isImplicitCross || (!autoTf.verifiedInliers && isNorthUpPlacePair),
              });
            }
          }
        } catch {}
      }
    } else {
      pred.method = parsed.primaryStreet ? 'offline-parser' : 'offline-tom';
    }
  } finally {
    if (pdf && typeof pdf.destroy === 'function') await pdf.destroy();
    else if (loadingTask && typeof loadingTask.destroy === 'function') await loadingTask.destroy();
  }

  pred.durationMs = Date.now() - t0;
  return evaluateCaseResult(rec, pred);
}

async function main() {
  // Load persistent local geocode cache so repeated selftest runs are fast and avoid public API rate limits
  const cachePath = path.join(BENCH_DIR, 'geocode-cache.json');
  let diskCache = {};
  let cacheDirty = false;
  if (fs.existsSync(cachePath)) {
    try {
      diskCache = JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
    } catch {}
  }
  setGeoCacheHooks({
    get: (k) => (Object.prototype.hasOwnProperty.call(diskCache, k) ? diskCache[k] : undefined),
    set: (k, v) => {
      diskCache[k] = v;
      cacheDirty = true;
    },
  });

  if (fs.existsSync(OCR_CACHE_PATH)) {
    try {
      ocrCache = JSON.parse(fs.readFileSync(OCR_CACHE_PATH, 'utf8')) || {};
    } catch {}
  }

  const { cases, planFiles } = loadBenchmarkCases();
  let selected = cases;
  if (SPLIT && SPLIT !== 'all') {
    const splitPath = path.join(BENCH_DIR, 'split.json');
    if (!fs.existsSync(splitPath)) throw new Error('benchmark/split.json mangler — opret split først.');
    const sp = JSON.parse(fs.readFileSync(splitPath, 'utf8'));
    const ids = sp[`${SPLIT}Ids`] || (SPLIT === 'dev' ? sp.devIds : SPLIT === 'holdout' ? sp.holdoutIds : null);
    if (!Array.isArray(ids)) throw new Error(`Ukendt split "${SPLIT}" i benchmark/split.json.`);
    const allowed = new Set(ids);
    selected = selected.filter((c) => allowed.has(c.id));
  }
  if (FILTER) {
    selected = selected.filter(
      (c) => c.fileName.toLowerCase().includes(FILTER) || c.gtAddress.toLowerCase().includes(FILTER)
    );
  }
  selected = selected.slice(0, LIMIT);

  const mode = `${OFFLINE ? 'offline' : USE_OCR ? 'live + OCR' : USE_CV ? 'live + CV' : 'live'} · split=${SPLIT} · region=${REGION}`;
  console.log(`\n=== vejarb-klassisk SELVTEST (${selected.length} sager · ${mode}) ===\n`);

  const results = [];
  const icon = { pass: 'PASS', near: 'NEAR', fail: 'FAIL' };

  for (let i = 0; i < selected.length; i++) {
    const rec = selected[i];
    const matchedFile = matchFileForCase(rec, planFiles);
    const res = await runSingleCase(rec, matchedFile);
    res.outsideRegion = Boolean(rec.gtCenter && !isPointInRegion(rec.gtCenter, REGION));
    results.push(res);

    if (!SUMMARY_ONLY) {
      const distTxt = res.effectiveLocErrM != null ? `${String(res.effectiveLocErrM).padStart(6)} m` : '     —  ';
      const u100 = res.effectiveLocErrM != null && res.effectiveLocErrM <= 100 ? '*' : ' ';
      const autoTxt =
        res.autoLineDistM != null
          ? `Linje(${res.autoLineDistM}m)`
          : res.hasAutoOverlay
            ? 'Overlay'
            : '—';
      const foundTxt = [res.foundStreet, res.foundPostcode, res.foundCity || res.foundMunicipality]
        .filter(Boolean)
        .join(', ')
        .slice(0, 30);
      console.log(
        `[${icon[res.status]}]${u100} ${String(i + 1).padStart(2)}/${selected.length} | ${res.fileName.slice(0, 30).padEnd(30)} | ${distTxt} | ${autoTxt.padEnd(11)} | ${foundTxt.padEnd(30)} | ${res.failReason || res.method}`
      );
    }

    if (getGeocodeHealth().nomAbortedForSession) {
      console.error('STOP: Nominatim afviste gentagne kald (403/429) — afbryder live-opslag.');
      break;
    }

    if (ocrCacheDirty && (i + 1) % 3 === 0) {
      try {
        fs.writeFileSync(OCR_CACHE_PATH, JSON.stringify(ocrCache), 'utf8');
        ocrCacheDirty = false;
      } catch {}
    }
    if (cacheDirty && (i + 1) % 5 === 0) {
      try {
        fs.writeFileSync(cachePath, JSON.stringify(diskCache), 'utf8');
        cacheDirty = false;
      } catch {}
    }
  }

  if (cacheDirty) {
    try {
      fs.writeFileSync(cachePath, JSON.stringify(diskCache), 'utf8');
    } catch {}
  }
  if (ocrCacheDirty) {
    try {
      fs.writeFileSync(OCR_CACHE_PATH, JSON.stringify(ocrCache), 'utf8');
    } catch {}
  }
  if (tesseractWorker) {
    try {
      await tesseractWorker.terminate();
    } catch {}
  }

  const outOfReg = results.filter((r) => r.outsideRegion);
  const counts = {
    total: results.length,
    under100: results.filter((r) => r.effectiveLocErrM != null && r.effectiveLocErrM <= 100).length,
    pass: results.filter((r) => r.status === 'pass').length,
    near: results.filter((r) => r.status === 'near').length,
    fail: results.filter((r) => r.status === 'fail').length,
    autoLine: results.filter((r) => r.autoLineDistM != null).length,
    autoOverlay: results.filter((r) => r.hasAutoOverlay).length,
    outsideTotal: outOfReg.length,
    outsideUnder100: outOfReg.filter((r) => r.effectiveLocErrM != null && r.effectiveLocErrM <= 100).length,
    outsidePass: outOfReg.filter((r) => r.status === 'pass').length,
    outsideNear: outOfReg.filter((r) => r.status === 'near').length,
  };
  const passRatePct = counts.total ? Math.round((counts.pass / counts.total) * 100) : 0;
  const u100RatePct = counts.total ? Math.round((counts.under100 / counts.total) * 100) : 0;

  const reportTag = SPLIT === 'all' ? 'last-report' : `last-report-${SPLIT}`;
  const prevJsonPath = path.join(BENCH_DIR, `${reportTag}.json`);
  let prevReport = null;
  if (fs.existsSync(prevJsonPath)) {
    try {
      prevReport = JSON.parse(fs.readFileSync(prevJsonPath, 'utf8'));
    } catch {}
  }
  const diff = !FILTER && !OFFLINE ? diffReports(results, prevReport) : null;

  const report = {
    runAt: new Date().toISOString(),
    mode,
    split: SPLIT,
    counts,
    passRatePct,
    u100RatePct,
    diff,
    results,
  };

  if (!FILTER && !OFFLINE) {
    fs.writeFileSync(prevJsonPath, JSON.stringify(report, null, 2), 'utf8');
    if (!SUMMARY_ONLY) {
      fs.writeFileSync(path.join(BENCH_DIR, `${reportTag}.md`), formatMarkdownReport(report), 'utf8');
    }
  }

  console.log('\n----------------------------------------------------------------');
  console.log(
    `SAMLET (${SPLIT}): <=100m: ${counts.under100}/${counts.total} (${u100RatePct}%) | <=500m: ${counts.pass}/${counts.total} (${passRatePct}%) | <=3km: ${counts.pass + counts.near}/${counts.total} | FAIL: ${counts.fail}`
  );
  console.log(
    `Auto-linje: ${counts.autoLine} | Auto-overlay: ${counts.autoOverlay} | Uden for region: ${counts.outsidePass}/${counts.outsideTotal} <=500m (${counts.outsideUnder100} <=100m, ${counts.outsideNear} near)`
  );
  if (diff && !SUMMARY_ONLY) {
    console.log(`Diff mod forrige (${SPLIT}): +${diff.improved} forbedret, -${diff.regressed} regressioner`);
    for (const d of diff.details) console.log(`  ${d}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
