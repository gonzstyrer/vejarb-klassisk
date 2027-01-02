// vejarb-klassisk — 100 % AI-fri frontend (PDF.js + Tesseract.js OCR + Photon/Nominatim/Overpass + OSRM + 2-punkts Helmert-overlay + Ruteplan)

import {
  escapeHtml,
  getSafeRawPreviewMime,
  isSafePreviewDataUrl,
  parseDanishClosureText,
  boostStreetsNearCvClosure,
  resolveClosureWithOpenGeo,
  searchDanishAutocomplete,
  findAnchorPairsFromPdfLabels,
  snapCoordToNamedRoadOsm,
} from './dk-parser.js?v=20270101i';
import {
  extractPdfTextWithLayout,
  extractGeoPdfFromBytes,
  geoPdfControlPairs,
  runDanishOcrOnCanvas,
} from './doc-extract.js?v=20261231g';
import {
  latLonToMercator,
  computeHelmertTransform,
  computeAffineTransform,
  planToLatLon,
  getPlanCornerLatLons,
  selectBestAutoTransform,
  nudgeOverlayTransform,
  projectClosureThroughTransform,
  createRotatedPlanLeafletLayer,
  estimatePlanMercatorWidth,
  matchPlanImageToBasemap,
} from './geo-overlay.js?v=20270102a';
import {
  detectClosureFeaturesFromImageData,
  extractPdfRedVectorPaths,
} from './cv-detect.js?v=20270102b';
import {
  polyLengthM,
  trimOsrmRouteToPreferredRoad,
  checkRoutesShared,
} from './shared-routes.js?v=20261230a';
import {
  getCorrectionStorageNames,
  sanitizeAttachmentZipName,
  buildZipBytes,
} from './shared-zip.js?v=20261230a';

const DF_TOKEN_STORAGE = 'vejarb_klassisk_df_token';
const REGION_STORAGE = 'vejarb_klassisk_region';
const THEME_STORAGE = 'vejarb_klassisk_theme';
const MAX_PLANS = 6;
const MAX_SAVED_CASES = 100;
const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs';
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs';

const {
  storageKey: CASES_STORAGE_KEY,
  dbName: CASES_IDB_NAME,
} = getCorrectionStorageNames(typeof window !== 'undefined' ? window.location?.pathname : '', 'vejarb-klassisk');
const CASES_IDB_STORE = 'files';

const $ = (id) => document.getElementById(id);

const state = {
  lat: 56.98,
  lon: 9.83,
  plans: [],
  activePlanIdx: 0,
  isSplitCompare: false,
  drawMode: 'closure', // 'closure' | 'detour' | 'pan'
  closureSegments: [], // [{ rawPts: [[lat,lon],...], snappedPts: [[lat,lon],...] }]
  activeClosureSegIdx: 0,
  closureRawPts: [], // synced mirror of closureSegments[0]
  closurePts: [], // synced mirror of closureSegments[0]
  extraClosureSegments: [], // synced mirror of closureSegments[1..]
  detourPts: [],
  lastParsed: null,
  lastResolved: null,
  lastRouteResult: null,
  overlayTransform: null,
  overlayLayer: null,
  overlayOpacity: 0.62,
  activeBasemap: 'osm', // 'osm' | 'df-skaerm' | 'aerial'
  calib: {
    active: false,
    step: 0, // 1=planP1, 2=mapP1, 3=planP2, 4=mapP2
    p1: null,
    g1: null,
    p2: null,
    g2: null,
    mapMarkers: [],
  },
};

let pdfjsLibCache = null;

// --- Theme ---
function initTheme() {
  const saved = localStorage.getItem(THEME_STORAGE);
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
}

$('btn-theme')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem(THEME_STORAGE, next);
});

// --- Status helper ---
function setStatus(msg, isError = false) {
  const el = $('status-bar');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = msg;
  el.classList.toggle('is-error', Boolean(isError));
  el.classList.remove('hidden');
}

// --- Leaflet Map & Basemaps (OpenStreetMap + Dataforsyningen Skærmkort / Ortofoto + Esri Satellite) ---
const map = L.map('map', { zoomControl: true }).setView([state.lat, state.lon], 9);
const closurePane = map.createPane('closurePane');
closurePane.style.zIndex = '460';

let currentBaseLayer = null;

function getDataforsyningenToken() {
  return (localStorage.getItem(DF_TOKEN_STORAGE) || '').trim();
}

function getPreferredRegion() {
  return localStorage.getItem(REGION_STORAGE) || 'nordjylland';
}

const dfWmsCache = new Map();
let basemapSeq = 0;

function extractXmlText(xml, tag) {
  const m = String(xml || '').match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'i'));
  return m ? m[1].trim() : '';
}

function extractCapabilitiesLayerNames(xml) {
  const names = [];
  const seen = new Set();
  for (const m of String(xml || '').matchAll(/<Layer\b[^>]*>[\s\S]{0,600}?<Name>([^<]+)<\/Name>/gi)) {
    const n = m[1].trim();
    if (!n || seen.has(n)) continue;
    seen.add(n);
    names.push(n);
  }
  return names;
}

async function testDataforsyningenWmsTile({ url, layers, version, format, transparent = false, paramName, token }) {
  const crsKey = version === '1.3.0' ? 'CRS' : 'SRS';
  const qs = new URLSearchParams({
    SERVICE: 'WMS',
    REQUEST: 'GetMap',
    VERSION: version,
    LAYERS: layers,
    STYLES: '',
    FORMAT: format,
    TRANSPARENT: transparent ? 'true' : 'false',
    WIDTH: '64',
    HEIGHT: '64',
    [crsKey]: 'EPSG:3857',
    BBOX: '1102000,7768000,1106000,7772000',
    [paramName]: token,
  });
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const resp = await fetch(`${url}?${qs.toString()}`, { signal: ctrl.signal });
    clearTimeout(timer);
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.ok && ct.startsWith('image/')) {
      return { ok: true, status: resp.status };
    }
    const body = ct.includes('xml') || ct.includes('text') || ct.includes('json') ? await resp.text() : '';
    const xmlErr = extractXmlText(body, 'ServiceException') || extractXmlText(body, 'ows:ExceptionText') || body.slice(0, 120).trim();
    return { ok: false, status: resp.status, ct, error: xmlErr };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Netværksfejl' };
  }
}

async function resolveDataforsyningenWms(mode, dfToken) {
  const cacheKey = `${mode}|${dfToken}`;
  if (dfWmsCache.has(cacheKey)) return dfWmsCache.get(cacheKey);

  // Official live endpoints per Klimadatastyrelsen's QLR catalogue:
  // - Dataforsyningen API-nøgle (auth.dataforsyningen.dk): api.dataforsyningen.dk/wms/forvaltning2 & /wms/kommunikation (?token=)
  // - Datafordeleren API-nøgle (portal.datafordeler.dk): wms.datafordeler.dk Skærmkort & Ortofoto Forår (?apikey=)
  const candidates =
    mode === 'df-skaerm'
      ? [
          {
            url: 'https://api.dataforsyningen.dk/wms/forvaltning2',
            layers: 'Basis_kort,Vejnavne_basiskort,Husnummer,Stednavne_basiskort',
            version: '1.3.0',
            format: 'image/png',
            paramName: 'token',
            label: 'DK Forvaltningskort (Dataforsyningen)',
          },
          {
            url: 'https://api.dataforsyningen.dk/wms/forvaltning2',
            layers: 'Basis_kort,Vejnavne_basiskort,Husnummer,Stednavne_basiskort',
            version: '1.1.1',
            format: 'image/png',
            paramName: 'token',
            label: 'DK Forvaltningskort (Dataforsyningen)',
          },
          {
            url: 'https://api.dataforsyningen.dk/wms/forvaltning2',
            layers: 'Basis_kort',
            version: '1.3.0',
            format: 'image/png',
            paramName: 'token',
            label: 'DK Forvaltningskort (Dataforsyningen)',
          },
          {
            url: 'https://api.dataforsyningen.dk/wms/kommunikation',
            layers: 'Kommunikation_basis',
            version: '1.3.0',
            format: 'image/png',
            paramName: 'token',
            label: 'DK Kommunikationskort (Dataforsyningen)',
          },
          {
            url: 'https://api.dataforsyningen.dk/wms/kommunikation',
            layers: 'Kommunikation_basis',
            version: '1.1.1',
            format: 'image/png',
            paramName: 'token',
            label: 'DK Kommunikationskort (Dataforsyningen)',
          },
          {
            url: 'https://wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/1.0.0/wms',
            layers: 'dtk_skaermkort',
            version: '1.3.0',
            format: 'image/jpeg',
            paramName: 'apikey',
            label: 'DK Skærmkort (Datafordeleren)',
          },
          {
            url: 'https://wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/1.0.0/wms',
            layers: 'dtk_skaermkort',
            version: '1.1.1',
            format: 'image/jpeg',
            paramName: 'apikey',
            label: 'DK Skærmkort (Datafordeleren)',
          },
        ]
      : [
          {
            url: 'https://wms.datafordeler.dk/GeoDanmarkOrto/orto_foraar/1.0.0/WMS',
            layers: 'orto_foraar',
            version: '1.3.0',
            format: 'image/jpeg',
            paramName: 'apikey',
            label: '12,5 cm dansk Ortofoto (Datafordeleren)',
          },
          {
            url: 'https://wms.datafordeler.dk/GeoDanmarkOrto/orto_foraar/1.0.0/WMS',
            layers: 'orto_foraar',
            version: '1.1.1',
            format: 'image/jpeg',
            paramName: 'apikey',
            label: '12,5 cm dansk Ortofoto (Datafordeleren)',
          },
          {
            url: 'https://api.dataforsyningen.dk/wms/forvaltning2',
            layers: 'Vejnavne_ortofoto,Husnummer_ortofoto',
            version: '1.3.0',
            format: 'image/png',
            transparent: true,
            overlayOnEsri: true,
            paramName: 'token',
            label: 'Esri Satellitfoto + danske vejnavne/husnumre (Dataforsyningen)',
          },
          {
            url: 'https://api.dataforsyningen.dk/wms/forvaltning2',
            layers: 'Vejnavne_ortofoto,Husnummer_ortofoto',
            version: '1.1.1',
            format: 'image/png',
            transparent: true,
            overlayOnEsri: true,
            paramName: 'token',
            label: 'Esri Satellitfoto + danske vejnavne/husnumre (Dataforsyningen)',
          },
        ];

  let lastErr = null;
  const probedCaps = new Set();
  const blockedUrls = new Set();
  const authFailedHosts = new Set();

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const host = new URL(cand.url).host;
    if (blockedUrls.has(cand.url) || authFailedHosts.has(host)) continue;

    const probe = await testDataforsyningenWmsTile({ ...cand, token: dfToken });
    if (probe.ok) {
      const resolved = { ok: true, ...cand };
      dfWmsCache.set(cacheKey, resolved);
      return resolved;
    }
    lastErr = { ...probe, url: cand.url };

    if (probe.status === 401) {
      authFailedHosts.add(host);
    } else if (probe.status === 403 || probe.status === 404) {
      blockedUrls.add(cand.url);
    } else if (probe.status === 200 && !probedCaps.has(cand.url)) {
      probedCaps.add(cand.url);
      try {
        const capUrl = `${cand.url}?SERVICE=WMS&REQUEST=GetCapabilities&${cand.paramName}=${encodeURIComponent(dfToken)}`;
        const capResp = await fetch(capUrl);
        if (capResp.ok) {
          const capXml = await capResp.text();
          const capLayers = extractCapabilitiesLayerNames(capXml);
          for (const capLayer of capLayers.slice(0, 4)) {
            if (capLayer === cand.layers) continue;
            const capProbe = await testDataforsyningenWmsTile({
              ...cand,
              layers: capLayer,
              token: dfToken,
            });
            if (capProbe.ok) {
              const resolved = { ok: true, ...cand, layers: capLayer };
              dfWmsCache.set(cacheKey, resolved);
              return resolved;
            }
          }
        }
      } catch {}
    }
  }

  const detail = lastErr?.error ? ` [${lastErr.error}]` : '';
  const ep = lastErr?.url ? ` (${lastErr.url.split('/').slice(-2).join('/')})` : '';
  let reason = `ukendt fejl${detail}`;
  if (lastErr?.status === 401) {
    reason = `nøglen blev afvist (HTTP 401 — tjek at hele API-nøglen er kopieret uden mellemrum, og at den ikke er udløbet)${detail}`;
  } else if (lastErr?.status === 403) {
    reason = `adgang nægtet (HTTP 403${ep}${detail} — tjek at produktet er slået til på API-nøglen)`;
  } else if (lastErr?.status === 404) {
    reason = `tjenesten blev ikke fundet (HTTP 404${ep})${detail}`;
  } else if (lastErr?.error) {
    reason = `WMS-svar (${lastErr.status || 'fejl'}${ep}): ${lastErr.error}`;
  }
  return { ok: false, status: lastErr?.status || 0, reason };
}

function buildBasemapLayer(mode, dfCfg = null) {
  const dfToken = getDataforsyningenToken();
  if (mode === 'df-skaerm' && dfToken && dfCfg?.ok) {
    return L.tileLayer.wms(dfCfg.url, {
      layers: dfCfg.layers,
      format: dfCfg.format || 'image/png',
      transparent: false,
      version: dfCfg.version || '1.3.0',
      [dfCfg.paramName || 'token']: dfToken,
      maxZoom: 20,
      attribution: '&copy; Klimadatastyrelsen / Dataforsyningen (CC BY 4.0)',
    });
  }
  if (mode === 'aerial') {
    const esri = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19,
      attribution: '&copy; Esri World Imagery',
    });
    if (dfToken && dfCfg?.ok) {
      const dfLayer = L.tileLayer.wms(dfCfg.url, {
        layers: dfCfg.layers,
        format: dfCfg.format || 'image/jpeg',
        transparent: Boolean(dfCfg.transparent),
        version: dfCfg.version || '1.3.0',
        [dfCfg.paramName || 'token']: dfToken,
        maxZoom: 21,
        attribution: '&copy; Klimadatastyrelsen / Dataforsyningen (CC BY 4.0)',
      });
      return dfCfg.overlayOnEsri ? L.layerGroup([esri, dfLayer]) : dfLayer;
    }
    return esri;
  }
  return L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap-bidragydere',
  });
}

async function setBasemap(mode) {
  const seq = ++basemapSeq;
  const dfToken = getDataforsyningenToken();
  if (mode === 'df-skaerm' && !dfToken) {
    setStatus('DK Skærmkort kræver en gratis nøgle fra dataforsyningen.dk (eller portal.datafordeler.dk) — åbner Indstillinger.', false);
    openSettingsDialog();
    return;
  }

  let dfCfg = null;
  if ((mode === 'df-skaerm' || mode === 'aerial') && dfToken) {
    setStatus(`Forbinder til dansk korttjeneste (${mode === 'df-skaerm' ? 'DK Skærmkort' : 'Luftfoto / Ortofoto'})...`);
    dfCfg = await resolveDataforsyningenWms(mode, dfToken);
    if (seq !== basemapSeq) return;
    if (!dfCfg.ok) {
      if (mode === 'df-skaerm') {
        setStatus(`Kunne ikke hente dansk kort: ${dfCfg.reason}`, true);
        return;
      }
      setStatus(`Kunne ikke hente dansk Ortofoto/lag (${dfCfg.reason}) — viser Esri Satellitfoto i stedet.`, true);
    }
  }

  if (currentBaseLayer) map.removeLayer(currentBaseLayer);
  currentBaseLayer = buildBasemapLayer(mode, dfCfg).addTo(map);
  state.activeBasemap = mode;
  $('btn-map-osm')?.classList.toggle('active', mode === 'osm');
  $('btn-map-df-skaerm')?.classList.toggle('active', mode === 'df-skaerm');
  $('btn-map-aerial')?.classList.toggle('active', mode === 'aerial');

  if (dfCfg?.ok) {
    setStatus(`Viser ${dfCfg.label || 'dansk kort'} (WMS ${dfCfg.version}).`);
  } else if (mode === 'aerial' && !dfToken) {
    setStatus('Viser gratis Esri Satellitfoto (indsæt gratis Dataforsyningen- eller Datafordeler-nøgle i Indstillinger).');
  }
}

setBasemap('osm');

$('btn-map-osm')?.addEventListener('click', () => setBasemap('osm'));
$('btn-map-df-skaerm')?.addEventListener('click', () => setBasemap('df-skaerm'));
$('btn-map-aerial')?.addEventListener('click', () => setBasemap('aerial'));

// Map feature layers
const centerMarker = L.marker([state.lat, state.lon], { draggable: true }).addTo(map);
centerMarker.on('dragend', () => {
  const ll = centerMarker.getLatLng();
  state.lat = Number(ll.lat.toFixed(6));
  state.lon = Number(ll.lng.toFixed(6));
});

const closureLayerGroup = L.layerGroup().addTo(map);
const detourLayerGroup = L.layerGroup().addTo(map);
const routesLayerGroup = L.layerGroup().addTo(map);
const routeHighlightLayerGroup = L.layerGroup().addTo(map);
const stopsLayerGroup = L.layerGroup().addTo(map);

function setCenter(lat, lon, zoom = null) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  state.lat = Number(lat.toFixed(6));
  state.lon = Number(lon.toFixed(6));
  centerMarker.setLatLng([state.lat, state.lon]);
  if (zoom != null) map.setView([state.lat, state.lon], zoom);
  else map.panTo([state.lat, state.lon]);
}

function syncLegacyClosureArrays() {
  const valid = state.closureSegments.filter((s) => s && (s.rawPts.length > 0 || s.snappedPts.length > 0));
  if (valid.length === 0) {
    state.closureRawPts = [];
    state.closurePts = [];
    state.extraClosureSegments = [];
    return;
  }
  state.closureRawPts = valid[0].rawPts || [];
  state.closurePts = valid[0].snappedPts.length >= 2 ? valid[0].snappedPts : valid[0].rawPts || [];
  state.extraClosureSegments = valid
    .slice(1)
    .map((s) => (s.snappedPts.length >= 2 ? s.snappedPts : s.rawPts))
    .filter((pts) => pts.length >= 2);
}

function setClosureSegmentsFromPolylines(polylines) {
  state.closureSegments = (polylines || [])
    .filter((pts) => Array.isArray(pts) && pts.length >= 2)
    .map((pts) => ({
      rawPts: [pts[0], pts[pts.length - 1]],
      snappedPts: pts,
    }));
  state.activeClosureSegIdx = Math.max(0, state.closureSegments.length - 1);
  syncLegacyClosureArrays();
}

async function resnapClosureSegment(segIdx) {
  const seg = state.closureSegments[segIdx];
  if (!seg) return;
  if (seg.rawPts.length >= 2 && $('chk-snap-road')?.checked) {
    seg.snappedPts = await snapPointsToRoadOsrm(seg.rawPts, state.lastResolved?.primaryStreet || '');
  } else {
    seg.snappedPts = [...seg.rawPts];
  }
  syncLegacyClosureArrays();
  redrawUserLines();
}

function redrawUserLines() {
  closureLayerGroup.clearLayers();
  detourLayerGroup.clearLayers();
  syncLegacyClosureArrays();

  let totalM = 0;
  let completedCount = 0;

  state.closureSegments.forEach((seg, segIdx) => {
    const linePts = seg.snappedPts.length >= 2 ? seg.snappedPts : seg.rawPts;
    if (linePts.length >= 2) {
      completedCount++;
      const segLenM = Math.round(polyLengthM(linePts, linePts[0][0]));
      totalM += segLenM;
      // Exact vejarb2 Danish O45 road-closure look: dark red halo + crisp white core + square red dashes on top pane
      L.polyline(linePts, {
        pane: 'closurePane',
        color: '#7f1d1d',
        weight: 10,
        opacity: 0.9,
        interactive: false,
      }).addTo(closureLayerGroup);
      L.polyline(linePts, {
        pane: 'closurePane',
        color: '#ffffff',
        weight: 6.5,
        opacity: 1,
        interactive: false,
      }).addTo(closureLayerGroup);
      L.polyline(linePts, {
        pane: 'closurePane',
        color: '#dc2626',
        weight: 6.5,
        dashArray: '10 8',
        lineCap: 'butt',
        opacity: 1,
        interactive: false,
      }).addTo(closureLayerGroup);
      const hitLine = L.polyline(linePts, {
        pane: 'closurePane',
        color: '#dc2626',
        weight: 16,
        opacity: 0,
        interactive: true,
      })
        .addTo(closureLayerGroup)
        .bindTooltip('Klik for at slette dette spærrede stykke', { sticky: true, direction: 'top', offset: [0, -10] });
      hitLine.on('click', (e) => {
        if (state.drawMode === 'closure' || state.drawMode === 'detour') return;
        L.DomEvent.stopPropagation(e);
        const wrap = document.createElement('div');
        wrap.className = 'seg-popup';
        const title = document.createElement('div');
        title.className = 'seg-popup-title';
        title.textContent = segLenM ? `Spærret strækning (${segLenM} m)` : 'Spærret strækning';
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-delete-seg';
        delBtn.textContent = '🗑️ Slet dette stykke';
        delBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          state.closureSegments.splice(segIdx, 1);
          state.activeClosureSegIdx = Math.max(0, state.closureSegments.length - 1);
          map.closePopup();
          redrawUserLines();
          setStatus(
            state.closureSegments.length
              ? `Spærret strækning slettet (${state.closureSegments.length} tilbage).`
              : 'Spærret strækning slettet.'
          );
        });
        wrap.appendChild(title);
        wrap.appendChild(delBtn);
        L.popup({ closeButton: true, offset: [0, -6] })
          .setLatLng(e.latlng)
          .setContent(wrap)
          .openOn(map);
      });
    }

    // Draggable handles matching vejarb2 (red dot with crisp white border; drag to move, right-click to delete)
    seg.rawPts.forEach((pt, ptIdx) => {
      const icon = L.divIcon({
        className: 'closure-handle-wrap',
        html: '<span class="closure-handle"></span>',
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      });
      const handle = L.marker(pt, {
        draggable: true,
        icon,
        zIndexOffset: 600,
      })
        .addTo(closureLayerGroup)
        .bindTooltip(
          ptIdx === 0 ? 'Spærring start (træk for at flytte · højreklik for at slette)' : 'Spærring slut (træk for at flytte · højreklik for at slette)',
          { direction: 'top', offset: [0, -8] }
        );

      handle.on('dragend', async () => {
        const ll = handle.getLatLng();
        seg.rawPts[ptIdx] = [Number(ll.lat.toFixed(6)), Number(ll.lng.toFixed(6))];
        state.activeClosureSegIdx = segIdx;
        setStatus('Finjusterer og snapper strækning til vejnettet (OSRM)...');
        await resnapClosureSegment(segIdx);
        const lenM = seg.snappedPts.length >= 2 ? Math.round(polyLengthM(seg.snappedPts, seg.snappedPts[0][0])) : 0;
        setStatus(`Spærring opdateret (${lenM} m).`);
      });

      handle.on('contextmenu', async () => {
        seg.rawPts.splice(ptIdx, 1);
        if (seg.rawPts.length === 0) {
          state.closureSegments.splice(segIdx, 1);
          state.activeClosureSegIdx = Math.max(0, state.closureSegments.length - 1);
          syncLegacyClosureArrays();
          redrawUserLines();
        } else {
          await resnapClosureSegment(segIdx);
        }
        setStatus('Ankerpunkt fjernet.');
      });
    });
  });

  if (state.detourPts.length >= 2) {
    L.polyline(state.detourPts, { color: '#f59e0b', weight: 4.5, dashArray: '7, 6', opacity: 0.95 }).addTo(detourLayerGroup);
  } else if (state.detourPts.length === 1) {
    L.circleMarker(state.detourPts[0], { radius: 5, color: '#d97706', fillColor: '#fef3c7', fillOpacity: 0.95, weight: 2 }).addTo(detourLayerGroup);
  }

  const helpEl = $('draw-help-text');
  if (helpEl) {
    helpEl.textContent =
      completedCount > 0
        ? `${completedCount} spærret strækning(er) (${Math.round(totalM)} m i alt) — træk i de røde prikker for at flytte ender, højreklik for at slette et punkt, eller klik "+ Ekstra spærring".`
        : 'Tip: Klik start- og slutpunkt på kortet (eller direkte gennem et aktivt 2-punkts overlay). Træk i de røde prikker for at flytte ender.';
  }
}

// --- OSRM Road Snapping (100 % classic, zero AI) ---
async function snapPointsToRoadOsrm(rawPts, preferredRoad = '') {
  if (!Array.isArray(rawPts) || rawPts.length < 2) return rawPts || [];
  const coordsStr = rawPts.map(([lat, lon]) => `${lon.toFixed(6)},${lat.toFixed(6)}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${coordsStr}?overview=full&geometries=geojson&steps=true`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8500);
      const resp = await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
      if (resp.ok) {
        const data = await resp.json();
        const route = data?.routes?.[0];
        if (route?.geometry?.coordinates?.length >= 2) {
          const snapped = preferredRoad
            ? trimOsrmRouteToPreferredRoad(route, preferredRoad)
            : route.geometry.coordinates.map(([lon, lat]) => [Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
          if (snapped && snapped.length >= 2) return snapped;
        }
      }
      if (resp.status !== 429 && resp.status < 500) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  return rawPts;
}

// --- Drawing tools ---
function setDrawMode(mode) {
  state.drawMode = mode;
  $('btn-mode-closure')?.classList.toggle('active', mode === 'closure');
  $('btn-mode-detour')?.classList.toggle('active', mode === 'detour');
  $('btn-mode-pan')?.classList.toggle('active', mode === 'pan');
  $('map')?.classList.toggle('is-drawing', mode === 'closure' || mode === 'detour');
}
setDrawMode('closure');

$('btn-mode-closure')?.addEventListener('click', () => setDrawMode('closure'));
$('btn-mode-detour')?.addEventListener('click', () => setDrawMode('detour'));
$('btn-mode-pan')?.addEventListener('click', () => setDrawMode('pan'));

$('btn-new-closure-seg')?.addEventListener('click', () => {
  setDrawMode('closure');
  const cur = state.closureSegments[state.activeClosureSegIdx];
  if (!cur || cur.rawPts.length >= 2) {
    state.closureSegments.push({ rawPts: [], snappedPts: [] });
    state.activeClosureSegIdx = state.closureSegments.length - 1;
  }
  setStatus(`Klar til ekstra spærret strækning #${state.activeClosureSegIdx + 1} — klik start- og slutpunkt på kortet.`);
});

$('btn-undo-point')?.addEventListener('click', async () => {
  if (state.drawMode === 'detour') {
    state.detourPts.pop();
    redrawUserLines();
    return;
  }
  let idx = state.activeClosureSegIdx;
  while (idx >= 0 && (!state.closureSegments[idx] || state.closureSegments[idx].rawPts.length === 0)) {
    state.closureSegments.splice(idx, 1);
    idx--;
  }
  if (idx < 0) return;
  state.activeClosureSegIdx = idx;
  state.closureSegments[idx].rawPts.pop();
  if (state.closureSegments[idx].rawPts.length === 0) {
    state.closureSegments.splice(idx, 1);
    state.activeClosureSegIdx = Math.max(0, state.closureSegments.length - 1);
    syncLegacyClosureArrays();
    redrawUserLines();
  } else {
    await resnapClosureSegment(idx);
  }
});

$('btn-clear-lines')?.addEventListener('click', () => {
  state.closureSegments = [];
  state.activeClosureSegIdx = 0;
  state.closureRawPts = [];
  state.closurePts = [];
  state.extraClosureSegments = [];
  state.detourPts = [];
  routesLayerGroup.clearLayers();
  stopsLayerGroup.clearLayers();
  $('routes-results')?.classList.add('hidden');
  redrawUserLines();
  setStatus('Linjer ryddet.');
});

map.on('click', async (e) => {
  const lat = Number(e.latlng.lat.toFixed(6));
  const lon = Number(e.latlng.lng.toFixed(6));

  // If 2-point overlay calibration is waiting for a map point:
  if (state.calib.active && (state.calib.step === 2 || state.calib.step === 4)) {
    handleCalibrationMapClick(lat, lon);
    return;
  }

  if (state.drawMode === 'pan') return;

  if (state.drawMode === 'detour') {
    state.detourPts.push([lat, lon]);
    if (state.detourPts.length >= 2 && $('chk-snap-road')?.checked) {
      state.detourPts = await snapPointsToRoadOsrm(state.detourPts);
    }
    redrawUserLines();
    return;
  }

  if (!state.closureSegments.length || !state.closureSegments[state.activeClosureSegIdx]) {
    state.closureSegments.push({ rawPts: [], snappedPts: [] });
    state.activeClosureSegIdx = state.closureSegments.length - 1;
  }
  const seg = state.closureSegments[state.activeClosureSegIdx];
  seg.rawPts.push([lat, lon]);

  if (seg.rawPts.length === 1) {
    seg.snappedPts = [...seg.rawPts];
    if (state.closureSegments.length === 1) setCenter(lat, lon);
    redrawUserLines();
    setStatus(`Startpunkt sat (strækning #${state.activeClosureSegIdx + 1}) — klik på spærringens slutpunkt på kortet.`);
  } else {
    if ($('chk-snap-road')?.checked) {
      setStatus('Snapper spærring til vejnettet (OSRM)...');
    }
    await resnapClosureSegment(state.activeClosureSegIdx);
    const pts = seg.snappedPts.length >= 2 ? seg.snappedPts : seg.rawPts;
    const lenM = Math.round(polyLengthM(pts, pts[0][0]));
    const mid = pts[Math.floor(pts.length / 2)];
    if (mid && state.closureSegments.length === 1) setCenter(mid[0], mid[1]);
    setStatus(`Spærret strækning #${state.activeClosureSegIdx + 1} tegnet (${lenM} m). Træk i prikkerne, klik "+ Ekstra spærring", eller tjek busruter.`);
  }
});

// --- Split Compare Viewer + Live PDF Vector Rendering + 90° Rotation + Calibration Marker Canvas ---
const MAX_PLAN_ZOOM = 12;
let planZoom = 1;
let planPanX = 0;
let planPanY = 0;
let planRotationDeg = 0;
let planDragStart = null;
let planPointerMoved = false;
let planHiresTimer = null;
let planHiresSeq = 0;
let planHiresRenderTask = null;

function getPlanRotationFitScale() {
  if (planRotationDeg % 180 === 0) return 1;
  const stage = $('plan-compare-stage');
  const img = $('plan-compare-img');
  if (!stage || !img) return 1;
  const stageW = stage.clientWidth;
  const stageH = stage.clientHeight;
  const imgW = img.offsetWidth;
  const imgH = img.offsetHeight;
  if (stageW < 20 || stageH < 20 || imgW < 20 || imgH < 20) return 1;
  return Math.min((stageW * 0.96) / imgH, (stageH * 0.96) / imgW);
}

// Map screen click (clientX, clientY) inside stage to normalized unrotated plan coordinates [0..1, 0..1]
function screenClientToPlanNorm(clientX, clientY) {
  const img = $('plan-compare-img');
  if (!img) return null;
  const r = img.getBoundingClientRect();
  if (r.width < 10 || r.height < 10) return null;
  const u = (clientX - r.left) / r.width;
  const v = (clientY - r.top) / r.height;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  if (planRotationDeg === 90) return { x: v, y: 1 - u };
  if (planRotationDeg === 180) return { x: 1 - u, y: 1 - v };
  if (planRotationDeg === 270) return { x: 1 - v, y: u };
  return { x: u, y: v };
}

// Map normalized unrotated plan coordinates (nx, ny) to stage CSS coordinates (sx, sy)
function planNormToStageXY(nx, ny) {
  const stage = $('plan-compare-stage');
  const img = $('plan-compare-img');
  if (!stage || !img) return null;
  const sr = stage.getBoundingClientRect();
  const ir = img.getBoundingClientRect();
  let u = nx;
  let v = ny;
  if (planRotationDeg === 90) {
    u = 1 - ny;
    v = nx;
  } else if (planRotationDeg === 180) {
    u = 1 - nx;
    v = 1 - ny;
  } else if (planRotationDeg === 270) {
    u = ny;
    v = 1 - nx;
  }
  return {
    x: ir.left - sr.left + u * ir.width,
    y: ir.top - sr.top + v * ir.height,
  };
}

function drawPlanOverlayMarkers() {
  const canvas = $('plan-compare-markers');
  const stage = $('plan-compare-stage');
  if (!canvas || !stage) return;
  const sr = stage.getBoundingClientRect();
  if (sr.width < 10 || sr.height < 10) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(sr.width * dpr);
  canvas.height = Math.round(sr.height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.scale(dpr, dpr);

  // Draw detected CV red segments & O45 clusters on active plan
  const active = state.plans[state.activePlanIdx];
  const cv = active?.cvResult;
  if (cv) {
    ctx.strokeStyle = 'rgba(220, 38, 38, 0.85)';
    ctx.lineWidth = 3;
    ctx.setLineDash([6, 4]);
    for (const seg of cv.redSegments || []) {
      if (!seg.points || seg.points.length < 2) continue;
      ctx.beginPath();
      seg.points.forEach(([nx, ny], idx) => {
        const pt = planNormToStageXY(nx, ny);
        if (!pt) return;
        if (idx === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const o of cv.o45Candidates || []) {
      const pt = planNormToStageXY(o.nx, o.ny);
      if (!pt) continue;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(220, 38, 38, 0.88)';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    for (const y of cv.yellowSigns || []) {
      const pt = planNormToStageXY(y.nx, y.ny);
      if (!pt) continue;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(250, 204, 21, 0.9)';
      ctx.fill();
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  // Draw 2-point calibration points
  const drawCalibDot = (normPt, label, color) => {
    if (!normPt) return;
    const pt = planNormToStageXY(normPt.x, normPt.y);
    if (!pt) return;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 12, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, pt.x, pt.y);
  };
  drawCalibDot(state.calib.p1, '1', '#16a34a');
  drawCalibDot(state.calib.p2, '2', '#2563eb');
  ctx.restore();
}

function clearPlanHiresOverlay() {
  if (planHiresTimer) {
    clearTimeout(planHiresTimer);
    planHiresTimer = null;
  }
  planHiresSeq++;
  if (planHiresRenderTask) {
    try {
      planHiresRenderTask.cancel();
    } catch {}
    planHiresRenderTask = null;
  }
  $('plan-compare-hires')?.classList.add('hidden');
}

function schedulePlanHiresRender(delayMs = 140) {
  if (!state.isSplitCompare) return;
  const active = state.plans[state.activePlanIdx];
  if (!active?.pdfPage) return;
  if (planHiresTimer) clearTimeout(planHiresTimer);
  planHiresTimer = setTimeout(() => {
    planHiresTimer = null;
    renderPlanHiresVector();
  }, delayMs);
}

async function renderPlanHiresVector() {
  if (!state.isSplitCompare || planDragStart) return;
  const active = state.plans[state.activePlanIdx];
  const pdfPage = active?.pdfPage;
  const stage = $('plan-compare-stage');
  const img = $('plan-compare-img');
  const canvas = $('plan-compare-hires');
  if (!pdfPage || !stage || !img || !canvas) return;

  const stageRect = stage.getBoundingClientRect();
  const imgRect = img.getBoundingClientRect();
  if (stageRect.width < 20 || stageRect.height < 20 || imgRect.width < 20 || imgRect.height < 20) return;

  const seq = ++planHiresSeq;
  if (planHiresRenderTask) {
    try {
      planHiresRenderTask.cancel();
    } catch {}
    planHiresRenderTask = null;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const wPx = Math.max(1, Math.round(stageRect.width * dpr));
  const hPx = Math.max(1, Math.round(stageRect.height * dpr));

  const leftInStage = imgRect.left - stageRect.left;
  const topInStage = imgRect.top - stageRect.top;
  const totalRotation = (((pdfPage.rotate || 0) + planRotationDeg) % 360 + 360) % 360;
  const baseVp = pdfPage.getViewport({ scale: 1, rotation: totalRotation });
  const pdfScale = (imgRect.width / Math.max(baseVp.width, 1)) * dpr;
  if (!Number.isFinite(pdfScale) || pdfScale <= 0) return;

  const pageX = leftInStage * dpr;
  const pageY = topInStage * dpr;
  const pageW = imgRect.width * dpr;
  const pageH = imgRect.height * dpr;

  // Render unclipped offscreen to keep transparency-group aerial orthophotos intact
  const fullVp = pdfPage.getViewport({
    scale: pdfScale,
    rotation: totalRotation,
    offsetX: pageX,
    offsetY: pageY,
  });
  const offCanvas = document.createElement('canvas');
  offCanvas.width = wPx;
  offCanvas.height = hPx;
  const ctx = offCanvas.getContext('2d');
  if (!ctx) return;

  const task = pdfPage.render({ canvasContext: ctx, viewport: fullVp });
  planHiresRenderTask = task;
  try {
    await task.promise;
  } catch (err) {
    if (err?.name === 'RenderingCancelledException') return;
    return;
  } finally {
    if (planHiresRenderTask === task) planHiresRenderTask = null;
  }

  if (seq !== planHiresSeq || !state.isSplitCompare || planDragStart) return;
  canvas.width = wPx;
  canvas.height = hPx;
  const dstCtx = canvas.getContext('2d');
  if (!dstCtx) return;
  dstCtx.clearRect(0, 0, wPx, hPx);
  dstCtx.save();
  dstCtx.beginPath();
  dstCtx.rect(pageX, pageY, pageW, pageH);
  dstCtx.clip();
  dstCtx.drawImage(offCanvas, 0, 0);
  dstCtx.restore();
  canvas.classList.remove('hidden');
}

function applyPlanCompareTransform() {
  const img = $('plan-compare-img');
  const readout = $('plan-zoom-readout');
  const rotBtn = $('btn-plan-rotate');
  const effScale = planZoom * getPlanRotationFitScale();
  if (img) {
    img.style.transform = `translate(${planPanX.toFixed(1)}px, ${planPanY.toFixed(1)}px) scale(${effScale.toFixed(3)}) rotate(${planRotationDeg}deg)`;
  }
  if (readout) readout.textContent = `${Math.round(planZoom * 100)}%`;
  if (rotBtn) {
    rotBtn.textContent = planRotationDeg ? `↻ ${planRotationDeg}°` : '↻ 90°';
    rotBtn.title = planRotationDeg
      ? `Roteret ${planRotationDeg}° — klik for at rotere 90° videre (R)`
      : 'Rotér skilteplan 90° med uret (R)';
  }
  clearPlanHiresOverlay();
  drawPlanOverlayMarkers();
  if (!planDragStart) schedulePlanHiresRender();
}

function rotatePlanCompare(deltaDeg = 90) {
  planRotationDeg = (((planRotationDeg + deltaDeg) % 360) + 360) % 360;
  const active = state.plans[state.activePlanIdx];
  if (active) active.rotationDeg = planRotationDeg;
  planPanX = 0;
  planPanY = 0;
  applyPlanCompareTransform();
}

function resetPlanCompareView() {
  planZoom = 1;
  planPanX = 0;
  planPanY = 0;
  applyPlanCompareTransform();
}

function updateSplitCompareActivePlan() {
  const pager = $('split-plan-pager');
  const idxEl = $('split-plan-index');
  if (pager && idxEl) {
    const multi = state.plans.length > 1;
    pager.classList.toggle('hidden', !multi);
    if (multi) idxEl.textContent = `${state.activePlanIdx + 1} / ${state.plans.length}`;
  }
  if (!state.isSplitCompare || !state.plans.length) return;
  const active = state.plans[state.activePlanIdx];
  const img = $('plan-compare-img');
  const fnEl = $('split-filename');
  if (img && active?.previewDataUrl) img.src = active.previewDataUrl;
  if (fnEl && active) {
    fnEl.textContent =
      state.plans.length > 1
        ? `Kort ${state.activePlanIdx + 1}/${state.plans.length}: ${active.fileName}`
        : active.fileName || 'Uploadet skilteplan';
  }
  planRotationDeg = (((Number(active?.rotationDeg) || 0) % 360) + 360) % 360;
  resetPlanCompareView();
}

function setSplitCompare(active) {
  const layout = $('main-layout');
  const bar = $('split-compare-bar');
  const pane = $('plan-compare-pane');
  const btn = $('btn-split-compare');
  const hasPlan = Boolean(state.plans.length);
  const shouldOpen = Boolean(active && hasPlan);
  state.isSplitCompare = shouldOpen;
  layout?.classList.toggle('is-split', shouldOpen);
  bar?.classList.toggle('hidden', !shouldOpen);
  pane?.classList.toggle('hidden', !shouldOpen);
  if (btn) btn.textContent = shouldOpen ? '✕ Luk delt' : '⇔ Delt visning';
  if (shouldOpen) {
    updateSplitCompareActivePlan();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => {
      drawPlanOverlayMarkers();
      schedulePlanHiresRender(40);
    }, 220);
  } else {
    clearPlanHiresOverlay();
    if (state.calib.active) cancelCalibration();
  }
  requestAnimationFrame(() => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 180);
}

// --- 2-Point Overlay Calibration (2D Helmert) ---
function clearCalibrationMapMarkers() {
  for (const m of state.calib.mapMarkers) {
    try {
      map.removeLayer(m);
    } catch {}
  }
  state.calib.mapMarkers = [];
}

function updateCalibUI() {
  const banner = $('calib-banner');
  const pill = $('calib-step-pill');
  const instr = $('calib-instruction');
  const stage = $('plan-compare-stage');
  if (!banner || !pill || !instr) return;

  if (!state.calib.active) {
    banner.classList.add('hidden');
    stage?.classList.remove('is-calibrating');
    return;
  }
  banner.classList.remove('hidden');
  stage?.classList.toggle('is-calibrating', state.calib.step === 1 || state.calib.step === 3);
  const steps = {
    1: ['Trin 1/4', 'Klik på punkt 1 (fx et tydeligt kryds eller rundkørsel) på skilteplanen til venstre'],
    2: ['Trin 2/4', 'Klik nu på det SAMME punkt 1 på kortet til højre'],
    3: ['Trin 3/4', 'Klik på punkt 2 (et andet kryds i modsat ende) på skilteplanen til venstre'],
    4: ['Trin 4/4', 'Klik nu på det SAMME punkt 2 på kortet til højre — så lægges planen oven på kortet'],
  };
  const [label, text] = steps[state.calib.step] || ['Kalibrering', ''];
  pill.textContent = label;
  instr.textContent = text;
}

function startCalibration() {
  if (!state.plans.length) {
    setStatus('Upload først en skilteplan (PDF eller billede) for at bruge 2-punkts overlay.', true);
    return;
  }
  clearCalibrationMapMarkers();
  state.calib = { active: true, step: 1, p1: null, g1: null, p2: null, g2: null, mapMarkers: [] };
  if (!state.isSplitCompare) setSplitCompare(true);
  updateCalibUI();
  drawPlanOverlayMarkers();
}

function cancelCalibration() {
  clearCalibrationMapMarkers();
  state.calib = { active: false, step: 0, p1: null, g1: null, p2: null, g2: null, mapMarkers: [] };
  updateCalibUI();
  drawPlanOverlayMarkers();
}

function handleCalibrationPlanClick(normPt) {
  if (state.calib.step === 1) {
    state.calib.p1 = normPt;
    state.calib.step = 2;
  } else if (state.calib.step === 3) {
    state.calib.p2 = normPt;
    state.calib.step = 4;
  }
  updateCalibUI();
  drawPlanOverlayMarkers();
}

function handleCalibrationMapClick(lat, lon) {
  const isFirst = state.calib.step === 2;
  const color = isFirst ? '#16a34a' : '#2563eb';
  const label = isFirst ? '1' : '2';
  const marker = L.circleMarker([lat, lon], {
    radius: 9,
    color: '#ffffff',
    weight: 2.5,
    fillColor: color,
    fillOpacity: 0.95,
  })
    .bindTooltip(`Kalibrering ${label}`, { permanent: true, direction: 'top' })
    .addTo(map);
  state.calib.mapMarkers.push(marker);

  if (isFirst) {
    state.calib.g1 = { lat, lon };
    state.calib.step = 3;
    updateCalibUI();
  } else {
    state.calib.g2 = { lat, lon };
    const active = state.plans[state.activePlanIdx];
    const aspect = active?.canvas?.width && active?.canvas?.height ? active.canvas.width / active.canvas.height : 1;
    const tf = computeHelmertTransform(state.calib.p1, state.calib.p2, state.calib.g1, state.calib.g2, { aspect });
    cancelCalibration();
    if (!tf) {
      setStatus('De to kalibreringspunkter lå for tæt på hinanden — prøv igen med to punkter længere fra hinanden.', true);
      return;
    }
    activatePlanOverlay(tf, '2-punkts kalibrering', { autoProjectCv: true });
  }
}

function activatePlanOverlay(
  transform,
  sourceLabel = '2-punkts kalibrering',
  { autoProjectCv = false, requireSnap = false, fitToBounds = true } = {}
) {
  const active = state.plans[state.activePlanIdx];
  if (!active || !transform) return Promise.resolve(false);
  removePlanOverlay();

  return new Promise((resolve) => {
    const img = new Image();
    img.onerror = () => resolve(false);
    img.onload = async () => {
      state.overlayTransform = transform;
      state.overlaySourceLabel = sourceLabel;
      active.overlayTransform = transform;
      state.overlayLayer = createRotatedPlanLeafletLayer(L, img, transform, { opacity: state.overlayOpacity }).addTo(map);

      if (fitToBounds) {
        const corners = getPlanCornerLatLons(transform, 1, 1);
        if (corners) {
          map.fitBounds([
            [corners.topLeft.lat, corners.topLeft.lon],
            [corners.topRight.lat, corners.topRight.lon],
            [corners.bottomRight.lat, corners.bottomRight.lon],
            [corners.bottomLeft.lat, corners.bottomLeft.lon],
          ], { padding: [30, 30] });
        }
      }

      const controls = $('overlay-controls');
      const meta = $('overlay-meta');
      const projBtn = $('btn-project-cv');
      controls?.classList.remove('hidden');
      if (meta) {
        meta.textContent = `${sourceLabel} · rotation ${transform.rotationDeg}°`;
      }

      // Preview what closure feature can actually be projected through this overlay (so user never clicks blindly)
      const cv = active.cvResult;
      const anchorCenter = state.lastResolved?.center || active.geoPdf?.center || null;
      const previewProj = cv
        ? projectClosureThroughTransform(
            transform,
            {
              redVectors: cv.vectorRedCount > 0 ? cv.redSegments.filter((s) => s.source === 'pdf-red-vector') : [],
              redSegments: cv.redSegments || [],
              o45Candidates: cv.o45Candidates || [],
              yellowSigns: cv.yellowSigns || [],
            },
            { anchorCenter }
          )
        : null;
      const hasProjectableCv = Boolean(previewProj?.center);
      if (projBtn) {
        projBtn.classList.toggle('hidden', !hasProjectableCv);
        if (hasProjectableCv) {
          if (previewProj.source === 'o45-barriers') {
            projBtn.textContent = `✨ Overfør spærring mellem ${previewProj.o45Points?.length || 2} O45-bomme`;
          } else if (previewProj.source === 'o45-barrier') {
            projBtn.textContent = '✨ Centrér på fundet O45-spærring';
          } else {
            projBtn.textContent = `✨ Overfør fundet rød spærringslinje (${previewProj.segments?.length || 1})`;
          }
        }
      }

      // Ensure drawing mode is ready right away for click-through drawing on the overlay
      setDrawMode('closure');

      const shouldRunAutoProject =
        hasProjectableCv &&
        (autoProjectCv === true || (autoProjectCv === 'o45-only' && previewProj.source === 'o45-barriers'));
      if (shouldRunAutoProject) {
        const applied = await projectDetectedCvToMap({ requireSnap });
        if (applied && meta) {
          const kindTxt =
            previewProj.source === 'o45-barriers'
              ? 'spærring sat mellem O45-bomme'
              : 'spærring overført automatisk';
          meta.textContent = `${sourceLabel} · rotation ${transform.rotationDeg}° · ${kindTxt}`;
        }
        resolve(Boolean(applied));
        return;
      }

      setStatus(
        hasProjectableCv
          ? `Skilteplan lagt oven på kortet (${sourceLabel}, rotation ${transform.rotationDeg}°). Eksakt tekst-spærring beholdt — brug knappen i overlay-boksen hvis du vil skifte til planens ${previewProj.source === 'o45-barriers' ? 'O45-bomme' : 'røde linje'}.`
          : `Skilteplan lagt oven på kortet (${sourceLabel}, rotation ${transform.rotationDeg}°). Klik direkte oven på overlayet for at tegne start- og slutpunkt langs den spærrede vej.`
      );
      resolve(false);
    };
    img.src = active.previewDataUrl;
  });
}

function removePlanOverlay() {
  if (state.overlayLayer) {
    try {
      map.removeLayer(state.overlayLayer);
    } catch {}
    state.overlayLayer = null;
  }
  state.overlayTransform = null;
  state.overlaySourceLabel = '';
  $('overlay-controls')?.classList.add('hidden');
}

function nudgeActiveOverlay(delta) {
  if (!state.overlayTransform) return;
  const nextTf = nudgeOverlayTransform(state.overlayTransform, delta);
  if (!nextTf) return;
  activatePlanOverlay(nextTf, state.overlaySourceLabel || 'Finjusteret overlay', {
    autoProjectCv: false,
    fitToBounds: false,
  });
}

async function projectDetectedCvToMap({ requireSnap = false } = {}) {
  const active = state.plans[state.activePlanIdx];
  const tf = state.overlayTransform;
  const cv = active?.cvResult;
  if (!tf || !cv) return;

  const preferredRoad = state.lastResolved?.primaryStreet || '';
  const anchorCenter = state.lastResolved?.center || active?.geoPdf?.center || null;
  const proj = projectClosureThroughTransform(
    tf,
    {
      redVectors: cv.vectorRedCount > 0 ? cv.redSegments.filter((s) => s.source === 'pdf-red-vector') : [],
      redSegments: cv.redSegments || [],
      o45Candidates: cv.o45Candidates || [],
      yellowSigns: cv.yellowSigns || [],
    },
    { anchorCenter }
  );

  const projectedSegs = [];
  // Special case: 2+ O45 barriers detected on a verified overlay -> route directly between the two O45 barriers along the road!
  if (proj?.source === 'o45-barriers' && Array.isArray(proj.o45Points) && proj.o45Points.length >= 2) {
    let o45Pair = proj.segments?.[0]?.length >= 2 ? proj.segments[0] : [
      [proj.o45Points[0].lat, proj.o45Points[0].lon],
      [proj.o45Points[1].lat, proj.o45Points[1].lon],
    ];
    // Scale-aware road snap for O45 barriers: tight 42 m on dense city plans (e.g. Blåsigvej),
    // up to 320 m perpendicular onto the named primary road on 1:10.000+ overview plans (e.g. Hylholtvej with callout pins!)
    const scaleM = tf.scaleMPerUnit || 1000;
    const strictLimitM = Math.max(42, Math.min(320, Math.round(scaleM * 0.032)));
    const fallbackLimitM = Math.max(75, Math.min(420, Math.round(scaleM * 0.045)));
    const queryRadiusM = Math.max(120, fallbackLimitM + 60);

    const o45RoadCands = [
      ...preferredRoad.split(/\s*[/,&]\s*/).map((s) => s.trim()).filter(Boolean),
      ...(state.lastParsed?.streetCandidates || []),
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    if (o45RoadCands.length && proj.o45Points.length >= 2 && $('chk-snap-road')?.checked) {
      const snappedAll = [];
      for (const pt of proj.o45Points.slice(0, 8)) {
        try {
          const sn = await snapCoordToNamedRoadOsm(pt, o45RoadCands, queryRadiusM, { maxSnapM: fallbackLimitM });
          if (sn && sn.distFromCoordM <= fallbackLimitM) {
            snappedAll.push({ lat: sn.lat, lon: sn.lon, dist: sn.distFromCoordM, weight: pt.weight || 1 });
          }
        } catch {}
      }
      const strictOnRoad = snappedAll.filter((p) => p.dist <= strictLimitM);
      const onRoad = strictOnRoad.length >= 2 ? strictOnRoad : snappedAll;
      if (onRoad.length >= 2) {
        // Pick the two road-snapped O45 barriers spanning the work zone (18..5000 m apart)
        let bestPairPts = null;
        let bestSpan = 0;
        for (let i = 0; i < onRoad.length; i++) {
          for (let j = i + 1; j < onRoad.length; j++) {
            const dLat = (onRoad[j].lat - onRoad[i].lat) * 111320;
            const dLon = (onRoad[j].lon - onRoad[i].lon) * 111320 * Math.cos((onRoad[i].lat * Math.PI) / 180);
            const d = Math.hypot(dLat, dLon);
            if (d >= 18 && d <= 5000 && d > bestSpan) {
              bestSpan = d;
              bestPairPts = [
                [onRoad[i].lat, onRoad[i].lon],
                [onRoad[j].lat, onRoad[j].lon],
              ];
            }
          }
        }
        if (bestPairPts) o45Pair = bestPairPts;
      }
    }
    // Pass empty preferredRoad so OSRM routes the entire closure across road name changes (e.g. Ny Hadsundvej -> Valsgaardvej)
    const routed = $('chk-snap-road')?.checked
      ? await snapPointsToRoadOsrm(o45Pair, '')
      : o45Pair;
    if (routed?.length >= 2) {
      projectedSegs.push(routed);
    }
  } else if (proj?.center) {
    const isGeoPdf = tf.kind === 'affine';
    const maxSnapDistM = isGeoPdf ? 90 : tf.scaleMPerUnit > 4000 ? 480 : 260;
    const roadCands = [preferredRoad, ...(state.lastParsed?.streetCandidates || [])].filter(Boolean);
    const snapped =
      $('chk-snap-road')?.checked && roadCands.length
        ? await snapCoordToNamedRoadOsm(proj.center, roadCands, Math.max(180, maxSnapDistM + 60), { maxSnapM: maxSnapDistM })
        : null;
    if (snapped && snapped.distFromCoordM <= maxSnapDistM && Array.isArray(snapped.segment) && snapped.segment.length >= 2) {
      projectedSegs.push(snapped.segment);
    } else if (requireSnap) {
      return;
    } else {
      // Guard: never let a coarse unsnapped Auto-overlay drag an explicitly named filename road > 650 m off-road
      if (!isGeoPdf && anchorCenter && state.lastParsed?.fileNameHints?.streets?.length) {
        const dLat = (proj.center.lat - anchorCenter.lat) * 111320;
        const dLon = (proj.center.lon - anchorCenter.lon) * 111320 * Math.cos((anchorCenter.lat * Math.PI) / 180);
        if (Math.hypot(dLat, dLon) > 650) {
          setStatus('Auto-overlayets røde linje lå for langt fra den navngivne vej — beholdt vejopslaget.', false);
          return;
        }
      }
      if (proj.segments?.length) {
        for (const gpsPts of proj.segments.slice(0, 3)) {
          if (gpsPts.length >= 2) {
            const s = $('chk-snap-road')?.checked
              ? await snapPointsToRoadOsrm([gpsPts[0], gpsPts[gpsPts.length - 1]], preferredRoad)
              : gpsPts;
            projectedSegs.push(s);
          }
        }
      } else {
        setCenter(proj.center.lat, proj.center.lon, 16);
        setStatus('Centrerede kortet på fundet O45-spærring fra skilteplanen — klik langs vejen for at finjustere strækningen.');
        return;
      }
    }
  }

  if (!projectedSegs.length) {
    setStatus('Ingen røde linjer eller O45-par kunne projiceres — klik direkte oven på overlayet i stedet.', true);
    return false;
  }

  setClosureSegmentsFromPolylines(projectedSegs);
  const mid = state.closurePts[Math.floor(state.closurePts.length / 2)];
  if (mid) setCenter(mid[0], mid[1]);
  redrawUserLines();
  const lenM = Math.round(polyLengthM(state.closurePts, state.closurePts[0][0]));
  const srcDesc =
    proj?.source === 'o45-barriers'
      ? 'mellem de 2 fundne O45-spærrebomme'
      : 'fra skilteplanens røde spærringslinje';
  setStatus(`Spærring placeret automatisk ${srcDesc} (${lenM} m, snappet til vejnettet) — træk i de røde prikker for at finjustere.`);
  return true;
}

// --- 100 % AI-free Automatic Image-to-Basemap Overlay Alignment ---
function loadCorsImage(url, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = url;
  });
}

async function fetchOsmBasemapForMatching(center, halfSpanMercM, zoom) {
  const world = 20037508.342789244 * 2;
  const n = Math.pow(2, zoom);
  const mercToTile = (mx, my) => ({
    tx: ((mx + world / 2) / world) * n,
    ty: ((world / 2 - my) / world) * n,
  });
  const tileToMerc = (tx, ty) => ({
    mx: (tx / n) * world - world / 2,
    my: world / 2 - (ty / n) * world,
  });

  const c = latLonToMercator(center.lat, center.lon);
  const tl = mercToTile(c.x - halfSpanMercM, c.y + halfSpanMercM);
  const br = mercToTile(c.x + halfSpanMercM, c.y - halfSpanMercM);
  const minTx = Math.floor(tl.tx);
  const maxTx = Math.floor(br.tx);
  const minTy = Math.floor(tl.ty);
  const maxTy = Math.floor(br.ty);
  const cols = maxTx - minTx + 1;
  const rows = maxTy - minTy + 1;
  if (cols <= 0 || rows <= 0 || cols * rows > 36) return null;

  const jobs = [];
  for (let ty = minTy; ty <= maxTy; ty++) {
    for (let tx = minTx; tx <= maxTx; tx++) {
      const url = `https://tile.openstreetmap.org/${zoom}/${tx}/${ty}.png`;
      jobs.push(loadCorsImage(url).then((img) => ({ tx, ty, img })));
    }
  }
  const tiles = await Promise.all(jobs);
  const loadedCount = tiles.filter((t) => t.img).length;
  if (loadedCount < Math.ceil(tiles.length * 0.75)) return null;

  const canvas = document.createElement('canvas');
  canvas.width = cols * 256;
  canvas.height = rows * 256;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f2efe9';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const t of tiles) {
    if (t.img) ctx.drawImage(t.img, (t.tx - minTx) * 256, (t.ty - minTy) * 256);
  }
  try {
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const nw = tileToMerc(minTx, minTy);
    const se = tileToMerc(maxTx + 1, maxTy + 1);
    return {
      imgData,
      mercBounds: { minX: nw.mx, maxX: se.mx, minY: se.my, maxY: nw.my },
      source: 'OpenStreetMap',
    };
  } catch {
    return null;
  }
}

async function fetchDfWmsBasemapForMatching(center, halfSpanMercM) {
  const dfToken = getDataforsyningenToken();
  if (!dfToken) return null;
  const dfCfg = await resolveDataforsyningenWms('df-skaerm', dfToken);
  if (!dfCfg?.ok) return null;

  const c = latLonToMercator(center.lat, center.lon);
  const minX = c.x - halfSpanMercM;
  const maxX = c.x + halfSpanMercM;
  const minY = c.y - halfSpanMercM;
  const maxY = c.y + halfSpanMercM;
  const crsKey = dfCfg.version === '1.3.0' ? 'CRS' : 'SRS';
  // Prefer pure Basis_kort without text clutter when using forvaltning2
  const cleanLayers = dfCfg.url.includes('/wms/forvaltning2') ? 'Basis_kort' : dfCfg.layers;
  const qs = new URLSearchParams({
    SERVICE: 'WMS',
    REQUEST: 'GetMap',
    VERSION: dfCfg.version || '1.3.0',
    LAYERS: cleanLayers,
    STYLES: '',
    FORMAT: dfCfg.format || 'image/png',
    TRANSPARENT: 'false',
    WIDTH: '512',
    HEIGHT: '512',
    [crsKey]: 'EPSG:3857',
    BBOX: `${minX},${minY},${maxX},${maxY}`,
    [dfCfg.paramName || 'token']: dfToken,
  });
  const img = await loadCorsImage(`${dfCfg.url}?${qs.toString()}`, 7000);
  if (!img) return null;

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f6f4ef';
  ctx.fillRect(0, 0, 512, 512);
  ctx.drawImage(img, 0, 0, 512, 512);
  try {
    return {
      imgData: ctx.getImageData(0, 0, 512, 512),
      mercBounds: { minX, maxX, minY, maxY },
      source: 'DK Skærmkort',
    };
  } catch {
    return null;
  }
}

function getDownscaledPlanImageData(planCanvas, maxWidth = 1000) {
  if (!planCanvas?.width || !planCanvas?.height) return null;
  if (planCanvas.width <= maxWidth) {
    return planCanvas.getContext('2d')?.getImageData(0, 0, planCanvas.width, planCanvas.height) || null;
  }
  const scale = maxWidth / planCanvas.width;
  const tmp = document.createElement('canvas');
  tmp.width = Math.round(planCanvas.width * scale);
  tmp.height = Math.round(planCanvas.height * scale);
  const ctx = tmp.getContext('2d');
  ctx.drawImage(planCanvas, 0, 0, tmp.width, tmp.height);
  return ctx.getImageData(0, 0, tmp.width, tmp.height);
}

function chooseOsmZoomForSpan(halfSpanMercM) {
  if (halfSpanMercM >= 14000) return 11;
  if (halfSpanMercM >= 7500) return 12;
  if (halfSpanMercM >= 3500) return 13;
  if (halfSpanMercM >= 2100) return 14;
  if (halfSpanMercM >= 700) return 15;
  return 16;
}

function computeOverlayPhysicalConstraints(active, parsed, resolved, center) {
  const pageW = active?.textInfo?.pageWidth || (active?.pdfPage?.view ? Math.abs(active.pdfPage.view[2] - active.pdfPage.view[0]) : 0);
  const expectedMercW =
    parsed?.mapScale && pageW ? estimatePlanMercatorWidth(parsed.mapScale, pageW, center?.lat || 56.8) : null;

  let minKnownMercW = 0;
  const eps = resolved?.endpoints || state.closurePts || [];
  if (eps.length >= 2) {
    const pStart = latLonToMercator(eps[0][0], eps[0][1]);
    const pEnd = latLonToMercator(eps[eps.length - 1][0], eps[eps.length - 1][1]);
    const spanMerc = Math.hypot(pEnd.x - pStart.x, pEnd.y - pStart.y);
    if (spanMerc >= 600) {
      minKnownMercW = Math.round(spanMerc * 0.72);
    }
  }
  if (!minKnownMercW && (parsed?.distanceMeters || 0) >= 600) {
    const cosLat = Math.max(0.25, Math.cos(((center?.lat || 56.8) * Math.PI) / 180));
    minKnownMercW = Math.round((parsed.distanceMeters / cosLat) * 0.65);
  }
  return { expectedMercW, minKnownMercW };
}

let overlaySearchAborted = false;
const yieldToBrowser = () => new Promise((r) => setTimeout(r, 0));

function setOverlaySearchingUI(isSearching) {
  $('btn-stop-overlay')?.classList.toggle('hidden', !isSearching);
}

$('btn-stop-overlay')?.addEventListener('click', () => {
  overlaySearchAborted = true;
  setStatus('Stopper automatisk overlay-søgning...');
});

async function tryImageBasedAutoOverlay(
  active,
  center,
  { parsed = null, resolved = null, preferRegional = false, onProgress = null } = {}
) {
  if (!active?.canvas || !center || !Number.isFinite(center.lat) || !Number.isFinite(center.lon)) return null;
  const planImgData = getDownscaledPlanImageData(active.canvas, 1000);
  if (!planImgData) return null;

  const { expectedMercW, minKnownMercW } = computeOverlayPhysicalConstraints(active, parsed, resolved, center);
  const isPortrait = planImgData.height > planImgData.width * 1.05;
  const hasDfToken = Boolean(getDataforsyningenToken());

  let windows = [];
  if (expectedMercW) {
    const halfSpan = Math.max(600, Math.round(expectedMercW * 0.95));
    windows = [
      {
        label: `1:${parsed.mapScale}`,
        halfSpanMercM: halfSpan,
        zoom: chooseOsmZoomForSpan(halfSpan),
        minMercW: Math.max(minKnownMercW, expectedMercW * 0.55),
        maxMercW: expectedMercW * 1.65,
      },
    ];
  } else {
    const allWindows = [
      { label: 'detaljekort', halfSpanMercM: 750, zoom: 15, minMercW: Math.max(minKnownMercW, 250), maxMercW: 1650 },
      { label: 'bykort', halfSpanMercM: 1650, zoom: 15, minMercW: Math.max(minKnownMercW, 700), maxMercW: 3600 },
      { label: 'mellemkort', halfSpanMercM: 4200, zoom: 13, minMercW: Math.max(minKnownMercW, 1800), maxMercW: 9500 },
      { label: 'regionalkort', halfSpanMercM: 9000, zoom: 12, minMercW: Math.max(minKnownMercW, 4500), maxMercW: 20000 },
      { label: 'oversigtskort', halfSpanMercM: 17000, zoom: 11, minMercW: Math.max(minKnownMercW, 10000), maxMercW: 36000 },
    ].filter((w) => w.maxMercW >= w.minMercW);
    windows = preferRegional ? [...allWindows].reverse() : allWindows;
  }

  let best = null;
  const qualityOf = (m) => (m ? m.score * Math.min(1.5, m.psr / 6) * Math.min(1.35, m.peakRatio || 1) : -1);
  const tryMatchOnBasemap = (base, w, rotations, extraOpts = {}) =>
    base
      ? matchPlanImageToBasemap(planImgData, base.imgData, base.mercBounds, {
          rotations,
          minMercW: w.minMercW,
          maxMercW: w.maxMercW,
          mustContainLatLon: center,
          ...extraOpts,
        })
      : null;

  // Forsøg 1/5: Hurtig standard-søgning i 0° / 90° / 180° / 270° mod OpenStreetMap
  const primaryRots = isPortrait ? [0, 90, 270, 180] : [0];
  const cachedOsmBases = [];

  for (const w of windows) {
    if (overlaySearchAborted) return null;
    onProgress?.(`Forsøg 1/5: Matcher kortgeometri (${w.label}${isPortrait ? ', 0°/90°/180°/270°' : ''})...`);
    await yieldToBrowser();
    const base = await fetchOsmBasemapForMatching(center, w.halfSpanMercM, w.zoom);
    cachedOsmBases.push({ w, base });
    const m = tryMatchOnBasemap(base, w, primaryRots);
    if (m && qualityOf(m) > qualityOf(best)) {
      best = { ...m, scaleLabel: w.label, source: 'OpenStreetMap' };
    }
    if (best && best.score >= 0.52 && best.psr >= 7.0 && (best.peakRatio || 1) >= 1.25) return best;
  }

  // For liggende kort: prøv også 90°/270°/180° i Forsøg 1 før vi går til fuld 360°
  if (!best && !isPortrait) {
    for (const { w, base } of cachedOsmBases) {
      if (overlaySearchAborted) return null;
      if (!base) continue;
      onProgress?.(`Forsøg 1/5: Prøver 90°/180°/270° (${w.label})...`);
      await yieldToBrowser();
      const m = tryMatchOnBasemap(base, w, [90, 270, 180]);
      if (m && qualityOf(m) > qualityOf(best)) {
        best = { ...m, scaleLabel: w.label, source: 'OpenStreetMap' };
      }
      if (best && best.score >= 0.52 && best.psr >= 7.0) return best;
    }
  }
  if (best) return best;

  // Forsøg 2/5: Fuld 360°-scanning i 10°-trin (alle 36 vinkler + ±2°/±4° fin-forfining) mod allerede hentede OSM-kort!
  const all36Angles = Array.from({ length: 36 }, (_, i) => i * 10);
  for (const { w, base } of cachedOsmBases) {
    if (overlaySearchAborted) return null;
    if (!base) continue;
    onProgress?.(`Forsøg 2/5: Scanner alle 360° vinkler (${w.label})...`);
    await yieldToBrowser();
    const m = tryMatchOnBasemap(base, w, all36Angles, {
      numScales: 10,
      coarseBaseW: 145,
      fineBaseW: 340,
      fineAngleDeltas: [-4, -2, 0, 2, 4],
    });
    if (m && qualityOf(m) > qualityOf(best)) {
      best = { ...m, scaleLabel: w.label, source: 'OpenStreetMap 360°' };
    }
    if (best) return best;
  }

  // Forsøg 3/5: Skift baggrundskort til Dataforsyningens rene Basis_kort (både rette og skrå 360°-vinkler)
  if (hasDfToken) {
    const cachedDfBases = [];
    for (const w of windows) {
      if (overlaySearchAborted) return null;
      onProgress?.(`Forsøg 3/5: Prøver DK Skærmkort Basis_kort (${w.label})...`);
      await yieldToBrowser();
      const dfBase = await fetchDfWmsBasemapForMatching(center, w.halfSpanMercM);
      if (!dfBase) continue;
      cachedDfBases.push({ w, base: dfBase });
      const m = tryMatchOnBasemap(dfBase, w, [0, 90, 270, 180]);
      if (m && qualityOf(m) > qualityOf(best)) {
        best = { ...m, scaleLabel: w.label, source: 'DK Skærmkort' };
      }
      if (best) return best;
    }
    for (const { w, base } of cachedDfBases) {
      if (overlaySearchAborted) return null;
      onProgress?.(`Forsøg 3/5: Scanner 360° på DK Skærmkort (${w.label})...`);
      await yieldToBrowser();
      const m = tryMatchOnBasemap(base, w, all36Angles, {
        numScales: 10,
        coarseBaseW: 145,
        fineBaseW: 340,
        fineAngleDeltas: [-4, -2, 0, 2, 4],
      });
      if (m && qualityOf(m) > qualityOf(best)) {
        best = { ...m, scaleLabel: w.label, source: 'DK Skærmkort 360°' };
      }
      if (best) return best;
    }
  }

  // Forsøg 4/5: Udvidet søgeområde (hvis tekst-opslaget ramte 2–3 km ved siden af på en lang landevej)
  if (!expectedMercW) {
    const wideSpan = preferRegional ? 14000 : 6500;
    const wideWin = {
      label: 'udvidet område',
      halfSpanMercM: wideSpan,
      zoom: chooseOsmZoomForSpan(wideSpan),
      minMercW: Math.max(minKnownMercW, 1200),
      maxMercW: wideSpan * 2.1,
    };
    if (!overlaySearchAborted) {
      onProgress?.('Forsøg 4/5: Udvider søgeområdet (0°/90°/180°/270° + 360°)...');
      await yieldToBrowser();
      const wideBase = await fetchOsmBasemapForMatching(center, wideWin.halfSpanMercM, wideWin.zoom);
      if (wideBase && !overlaySearchAborted) {
        const mCard = tryMatchOnBasemap(wideBase, wideWin, [0, 90, 270, 180], { containMargin: 0.35 });
        if (mCard) return { ...mCard, scaleLabel: wideWin.label, source: 'OpenStreetMap (udvidet)' };
        await yieldToBrowser();
        if (!overlaySearchAborted) {
          const m360 = tryMatchOnBasemap(wideBase, wideWin, all36Angles, {
            numScales: 10,
            coarseBaseW: 145,
            fineBaseW: 340,
            fineAngleDeltas: [-4, -2, 0, 2, 4],
            containMargin: 0.35,
          });
          if (m360) return { ...m360, scaleLabel: wideWin.label, source: 'OpenStreetMap 360° (udvidet)' };
        }
      }
    }
  }

  return best;
}

// Unified, strictly verified 5-stage zero-AI overlay pipeline:
// 1) GeoPDF -> 2) Image match (cardinal, 360°, DK Basis_kort, widened) -> 3) Deep OCR + intersection/label RANSAC
async function resolveBestVerifiedOverlay(
  active,
  center,
  { geoTf = null, parsed = null, resolved = null, allowExtraOcr = true, onProgress = null } = {}
) {
  if (!active) return null;
  if (geoTf) {
    return { transform: geoTf, label: 'Automatisk GeoPDF', kind: 'geopdf', confidence: 'high' };
  }
  if (!center || !Number.isFinite(center.lat) || !Number.isFinite(center.lon)) return null;

  overlaySearchAborted = false;
  setOverlaySearchingUI(true);
  try {
    const pageAspect =
      active.textInfo?.pageWidth && active.textInfo?.pageHeight
        ? active.textInfo.pageWidth / active.textInfo.pageHeight
        : active.canvas?.width && active.canvas?.height
          ? active.canvas.width / active.canvas.height
          : 1;
    const { expectedMercW, minKnownMercW } = computeOverlayPhysicalConstraints(active, parsed, resolved, center);
    const minMercW = expectedMercW ? Math.max(minKnownMercW, expectedMercW * 0.5) : minKnownMercW;
    const maxMercW = expectedMercW ? expectedMercW * 1.75 : 40000;

    // Forsøg 1–4: Multi-scale, multi-orientation (inkl. 360°), DK Basis_kort & udvidet billedmatch
    if (active.canvas && !overlaySearchAborted) {
      const preferRegional = Boolean(
        parsed?.betweenPlaces ||
          (parsed?.distanceMeters || 0) >= 1200 ||
          (active.cvResult?.yellowSigns?.length || 0) >= 6
      );
      const imgMatch = await tryImageBasedAutoOverlay(active, center, {
        parsed,
        resolved,
        preferRegional,
        onProgress,
      });
      if (imgMatch?.transform) {
        const scaleTxt = parsed?.mapScale ? ` · 1:${parsed.mapScale}` : '';
        return {
          transform: imgMatch.transform,
          label: `Verificeret billedmatch (${imgMatch.source}${scaleTxt})`,
          kind: 'image',
          confidence: 'high',
          score: imgMatch.score,
          psr: imgMatch.psr,
        };
      }
    }

    if (overlaySearchAborted) return null;

    // Forsøg 5/5: Dyb kort-OCR + OpenStreetMap vejkryds- og stednavns-RANSAC (løser også skrå CAD-stregkort som Hylholtvej & luftfotos!)
    if (allowExtraOcr && active.canvas && (active.textInfo?.mapLabels?.length || 0) < 4 && !active.ocrAttempted) {
      onProgress?.('Forsøg 5/5: Kører dyb kort-OCR for at finde vejkryds og ankerpunkter...');
      await yieldToBrowser();
      active.ocrAttempted = true;
      try {
        const extraOcr = await runDanishOcrOnCanvas(active.canvas, {
          onProgress,
          tryRotations: true,
        });
        if (extraOcr?.text && !active.ocrText) active.ocrText = extraOcr.text;
        if (Array.isArray(extraOcr?.mapLabels) && extraOcr.mapLabels.length) {
          active.textInfo = active.textInfo || { fullText: '', titleBlockText: '', mapLabels: [], charCount: 0 };
          active.textInfo.mapLabels = [...(active.textInfo.mapLabels || []), ...extraOcr.mapLabels];
        }
      } catch {}
    }

    if (!overlaySearchAborted && (active.textInfo?.mapLabels?.length || 0) >= 2) {
      onProgress?.('Forsøg 5/5: Krydstjekker vejkryds og stednavne på planen (Helmert RANSAC)...');
      await yieldToBrowser();
      try {
        const searchRadiusM = expectedMercW ? Math.max(8000, Math.round(expectedMercW * 0.7)) : 14000;
        const matched = await findAnchorPairsFromPdfLabels(active.textInfo.mapLabels, center, {
          municipality: resolved?.municipality || '',
          postcode: resolved?.postcode || '',
          searchRadiusM,
        });
        const autoTf = selectBestAutoTransform(matched, {
          aspect: pageAspect,
          minMercW,
          maxMercW,
          mustContainLatLon: center,
        });
        if (autoTf) {
          const distFrom0 = Math.min(autoTf.rotationDeg, 360 - autoTf.rotationDeg);
          const rmsOk = !Number.isFinite(autoTf.rmsErrorM) || autoTf.rmsErrorM <= Math.max(220, autoTf.scaleMPerUnit * 0.13);
          const isStrictlyVerified =
            (autoTf.verifiedInliers >= 1 && rmsOk) ||
            (autoTf.isPlacePair && distFrom0 <= 12);
          if (isStrictlyVerified) {
            const rmsTxt = autoTf.inlierCount >= 3 && Number.isFinite(autoTf.rmsErrorM) ? ` · ±${autoTf.rmsErrorM} m` : '';
            return {
              transform: autoTf,
              label: `Verificeret kortmatch (${autoTf.matchedPair.join(' + ')}${rmsTxt})`,
              kind: 'labels',
              confidence: autoTf.verifiedInliers >= 1 ? 'high' : 'medium',
              autoTf,
            };
          }
        }
      } catch {}
    }

    return null;
  } finally {
    setOverlaySearchingUI(false);
  }
}

async function runAutoOverlayAlignment() {
  const active = state.plans[state.activePlanIdx];
  if (!active?.canvas) {
    setStatus('Upload en skilteplan (PDF eller billede) først for at bruge Auto-overlay.', true);
    return;
  }
  const mapCtr = map.getCenter();
  const center =
    state.lastResolved?.center ||
    (state.closurePts.length ? { lat: state.closurePts[0][0], lon: state.closurePts[0][1] } : null) ||
    { lat: mapCtr.lat, lon: mapCtr.lng };

  const btn1 = $('btn-auto-overlay');
  const btn2 = $('btn-auto-overlay-split');
  if (btn1) btn1.disabled = true;
  if (btn2) btn2.disabled = true;

  try {
    const ov = await resolveBestVerifiedOverlay(active, center, {
      parsed: state.lastParsed,
      resolved: state.lastResolved,
      allowExtraOcr: true,
      onProgress: (msg) => setStatus(msg),
    });

    if (ov?.transform) {
      const hasExactTextClosure = /^(?:Indlejret koordinat|OpenStreetMap husnummer-interval|OpenStreetMap strækning mellem|OpenStreetMap by-til-by)/i.test(
        state.lastResolved?.method || ''
      );
      activatePlanOverlay(ov.transform, ov.label, {
        autoProjectCv: state.closureSegments.length === 0 || !hasExactTextClosure,
      });
      return;
    }

    setStatus(
      'Intet sikkert automatisk overlay fundet (skjuler usikre forslag). Panorér evt. hen over byen og prøv igen, eller brug "🎯 2-punkts overlay".',
      false
    );
  } finally {
    if (btn1) btn1.disabled = false;
    if (btn2) btn2.disabled = false;
  }
}

// --- File Upload & PDF/Image Loading ---
function renderPlanThumbs() {
  const strip = $('plan-thumbs-strip');
  if (!strip) return;
  if (state.plans.length <= 1) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = state.plans
    .map(
      (p, idx) =>
        `<button type="button" class="plan-thumb-chip${idx === state.activePlanIdx ? ' active' : ''}" data-select-plan="${idx}">
          <span>${idx + 1}. ${escapeHtml(p.fileName.slice(0, 22))}</span>
          <span data-del-plan="${idx}" title="Fjern kort">✕</span>
        </button>`
    )
    .join('');

  strip.querySelectorAll('[data-select-plan]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.getAttribute('data-select-plan'));
      if (Number.isFinite(idx)) selectActivePlan(idx);
    });
  });
  strip.querySelectorAll('[data-del-plan]').forEach((del) => {
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(del.getAttribute('data-del-plan'));
      if (Number.isFinite(idx)) removePlanAt(idx);
    });
  });
}

function syncActivePlanToUI() {
  const hasPlans = state.plans.length > 0;
  $('dropzone-empty')?.classList.toggle('hidden', hasPlans);
  $('dropzone-preview')?.classList.toggle('hidden', !hasPlans);
  $('ocr-extra-row')?.classList.toggle('hidden', !hasPlans);

  if (hasPlans) {
    const active = state.plans[state.activePlanIdx];
    const previewImg = $('plan-preview-img');
    if (previewImg) previewImg.src = active.previewDataUrl;
    const fnEl = $('plan-filename');
    if (fnEl) fnEl.textContent = active.fileName;
    renderPlanThumbs();
    if (state.isSplitCompare) updateSplitCompareActivePlan();
    const cvBadge = $('plan-cv-badge');
    if (cvBadge) {
      const rCount = active.cvResult?.redSegments?.length || 0;
      const oCount = active.cvResult?.o45Candidates?.length || 0;
      const yCount = active.cvResult?.yellowSigns?.length || 0;
      cvBadge.textContent =
        rCount || oCount || yCount
          ? `Detektion: ${rCount} rød(e) linje(r), ${oCount} O45, ${yCount} gule omkørselsskilte`
          : 'Scroll / træk for at inspicere · 2-punkts overlay lægger planen på kortet';
    }
  }
}

function selectActivePlan(idx) {
  if (!state.plans.length) return;
  state.activePlanIdx = ((idx % state.plans.length) + state.plans.length) % state.plans.length;
  syncActivePlanToUI();
}

function removePlanAt(idx) {
  if (idx < 0 || idx >= state.plans.length) return;
  if (state.plans.length === 1) {
    clearAllPlans();
    return;
  }
  const [removed] = state.plans.splice(idx, 1);
  if (removed?.objectUrl && !state.plans.some((p) => p.objectUrl === removed.objectUrl)) {
    try {
      URL.revokeObjectURL(removed.objectUrl);
    } catch {}
  }
  if (state.activePlanIdx >= state.plans.length) state.activePlanIdx = state.plans.length - 1;
  syncActivePlanToUI();
}

function clearAllPlans() {
  setSplitCompare(false);
  removePlanOverlay();
  planRotationDeg = 0;
  for (const p of state.plans) {
    if (p.objectUrl) {
      try {
        URL.revokeObjectURL(p.objectUrl);
      } catch {}
    }
  }
  state.plans = [];
  state.activePlanIdx = 0;
  state.lastParsed = null;
  state.lastResolved = null;
  const fi = $('file-input');
  if (fi) fi.value = '';
  const extra = $('extra-info-input');
  if (extra) extra.value = '';
  $('analysis-box')?.classList.add('hidden');
  syncActivePlanToUI();
}

function openUploadedInNewTab(e) {
  if (e) e.stopPropagation();
  const active = state.plans[state.activePlanIdx];
  if (active?.objectUrl) {
    window.open(active.objectUrl, '_blank', 'noopener,noreferrer');
    return;
  }
  if (isSafePreviewDataUrl(active?.previewDataUrl || '')) {
    window.open(active.previewDataUrl, '_blank', 'noopener,noreferrer');
    return;
  }
  setStatus('Kun PDF, PNG, JPEG og WebP kan åbnes råt i en ny fane.', true);
}

async function loadPdfJs() {
  if (pdfjsLibCache) return pdfjsLibCache;
  const lib = await import(PDFJS_CDN);
  lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  pdfjsLibCache = lib;
  return lib;
}

async function addPlanFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;
  if (state.plans.length >= MAX_PLANS) {
    setStatus(`Der er allerede ${MAX_PLANS} kort i sagen (maksimum).`, true);
    return;
  }

  const firstNewIdx = state.plans.length;
  for (const file of files) {
    if (state.plans.length >= MAX_PLANS) break;
    const safeMime = getSafeRawPreviewMime(file.type, file.name);
    if (!safeMime) {
      setStatus(`Filtypen for "${file.name}" understøttes ikke. Kun PDF, PNG, JPEG og WebP tillades.`, true);
      continue;
    }
    const objUrl = URL.createObjectURL(file);
    const rawFileKey = `raw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (safeMime === 'application/pdf') {
      setStatus(`Indlæser PDF (${file.name})...`);
      try {
        const pdfjs = await loadPdfJs();
        const buf = await file.arrayBuffer();
        const geoPdf = extractGeoPdfFromBytes(buf);
        const pdf = await pdfjs.getDocument({ data: buf.slice(0) }).promise;
        const pagesToLoad = Math.min(pdf.numPages, MAX_PLANS - state.plans.length);

        for (let pageNum = 1; pageNum <= pagesToLoad; pageNum++) {
          const page = await pdf.getPage(pageNum);
          const baseVp = page.getViewport({ scale: 1 });
          const scale = Math.min(3.2, 2400 / Math.max(baseVp.width, baseVp.height, 1));
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport }).promise;

          const previewUrl = canvas.toDataURL('image/jpeg', 0.9);
          const textInfo = await extractPdfTextWithLayout(page);
          const labelName = pdf.numPages > 1 ? `${file.name} (side ${pageNum}/${pdf.numPages})` : file.name;

          state.plans.push({
            id: `plan_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            fileName: labelName,
            rawFile: file,
            rawFileKey,
            rawFileName: file.name || 'skilteplan.pdf',
            mime: safeMime,
            previewDataUrl: previewUrl,
            canvas,
            objectUrl: objUrl,
            pdfPage: page,
            textInfo,
            geoPdf,
            ocrText: '',
            cvResult: null,
            rotationDeg: 0,
          });
        }
      } catch (err) {
        URL.revokeObjectURL(objUrl);
        setStatus(`Kunne ikke læse PDF (${file.name}): ${err.message}`, true);
      }
    } else {
      const dataUrl = await new Promise((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => resolve(null);
        r.readAsDataURL(file);
      });
      if (!dataUrl) {
        URL.revokeObjectURL(objUrl);
        continue;
      }
      const img = await new Promise((resolve) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => resolve(null);
        i.src = dataUrl;
      });
      const canvas = document.createElement('canvas');
      if (img) {
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        canvas.getContext('2d')?.drawImage(img, 0, 0);
      }
      state.plans.push({
        id: `plan_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        fileName: file.name || `Billede_${state.plans.length + 1}.jpg`,
        rawFile: file,
        rawFileKey,
        rawFileName: file.name || `Billede_${state.plans.length + 1}.jpg`,
        mime: safeMime,
        previewDataUrl: dataUrl,
        canvas,
        objectUrl: objUrl,
        pdfPage: null,
        textInfo: { fullText: '', titleBlockText: '', mapLabels: [], charCount: 0 },
        geoPdf: null,
        ocrText: '',
        cvResult: null,
        rotationDeg: 0,
      });
    }
  }

  if (state.plans.length > firstNewIdx) {
    state.activePlanIdx = firstNewIdx;
    syncActivePlanToUI();
    setStatus(`Indlæste ${state.plans.length} kort. Klik "Analysér uden AI" for automatisk PDF/OCR + kortopslag.`);
  }
}

// --- Full Classic (Zero-AI) Analysis Pipeline ---
async function runClassicAnalysis({ forceOcr = false } = {}) {
  const extraText = ($('extra-info-input')?.value || '').trim();
  const active = state.plans[state.activePlanIdx] || null;
  if (!active && !extraText) {
    setStatus('Upload en skilteplan (PDF/billede) eller skriv tekst om spærringen først.', true);
    return;
  }

  const analyzeBtn = $('btn-analyze-classic');
  if (analyzeBtn) analyzeBtn.disabled = true;

  try {
    let combinedText = extraText;
    let ocrMeta = null;

    if (active) {
      const pdfText = active.textInfo?.fullText || '';
      const pdfChars = active.textInfo?.charCount || 0;

      // Step A: Classic vector & pixel detection (red lines + O45 stripe clusters)
      setStatus('Analyserer farver, vektorlinjer og O45-striber lokalt i browseren...');
      let vectorReds = [];
      if (active.pdfPage && pdfjsLibCache) {
        try {
          vectorReds = await extractPdfRedVectorPaths(active.pdfPage, pdfjsLibCache);
        } catch {}
      }
      let pixelCv = { redSegments: [], o45Candidates: [], yellowPixelRatio: 0, redPixelCount: 0 };
      if (active.canvas && active.canvas.width > 0 && active.canvas.height > 0) {
        const imgData = active.canvas.getContext('2d')?.getImageData(0, 0, active.canvas.width, active.canvas.height);
        if (imgData) pixelCv = detectClosureFeaturesFromImageData(imgData);
      }
      // Prefer clean PDF red vectors when found, supplemented by pixel HSV segments & O45 stripe clusters
      active.cvResult = {
        redSegments: vectorReds.length ? [...vectorReds, ...pixelCv.redSegments].slice(0, 12) : pixelCv.redSegments,
        o45Candidates: pixelCv.o45Candidates,
        yellowSigns: pixelCv.yellowSigns || [],
        vectorRedCount: vectorReds.length,
        pixelRedCount: pixelCv.redSegments.length,
      };
      syncActivePlanToUI();
      drawPlanOverlayMarkers();

      // Step B: Smart local Danish OCR — also run when PDF text only has a short header
      // without postcode/city or < 2 street names (skip when PDF text already gives an explicit town-to-town bus detour like "Omkørsel Valsgaard-Hobro"!)
      const prelimParsed = parseDanishClosureText([extraText, active.textInfo?.titleBlockText, pdfText].filter(Boolean).join('\n'), active.fileName || '');
      const hasExplicitPlaces = Boolean(prelimParsed.betweenPlaces && pdfChars >= 80);
      const needsMapOcr =
        !extraText &&
        !hasExplicitPlaces &&
        (pdfChars < 30 || (!prelimParsed.postcode && prelimParsed.streetCandidates.length < 2));

      if ((forceOcr || needsMapOcr) && active.canvas) {
        active.ocrAttempted = true;
        try {
          ocrMeta = await runDanishOcrOnCanvas(active.canvas, {
            onProgress: (m) => setStatus(m),
            tryRotations: true,
          });
          active.ocrText = ocrMeta.text;
          if (Array.isArray(ocrMeta.mapLabels) && ocrMeta.mapLabels.length) {
            active.textInfo = active.textInfo || { fullText: '', titleBlockText: '', mapLabels: [], charCount: 0 };
            active.textInfo.mapLabels = [...(active.textInfo.mapLabels || []), ...ocrMeta.mapLabels];
          }
        } catch (err) {
          setStatus(`OCR kunne ikke gennemføres (${err.message}) — fortsætter med filnavn/tekst.`, false);
        }
      }

      const textSources = [extraText, active.textInfo?.titleBlockText, pdfText, active.ocrText].filter(Boolean);
      combinedText = textSources.join('\n');
    }

    // Step C: Deterministic Danish rule parser (+ spatial CV-proximity promotion on unlabelled scanned maps)
    setStatus('Udtrækker danske vejnavne, husnumre, kryds og postnumre...');
    let parsed = parseDanishClosureText(combinedText, active?.fileName || '');
    if (active?.textInfo?.mapLabels?.length && active?.cvResult) {
      parsed = boostStreetsNearCvClosure(parsed, active.textInfo.mapLabels, {
        redVectors: active.cvResult.vectorRedCount > 0 ? active.cvResult.redSegments.filter((s) => s.source === 'pdf-red-vector') : [],
        redSegments: active.cvResult.redSegments || [],
      });
    }
    state.lastParsed = parsed;

    let geoTf = null;
    let geoAnchor = null;
    const pageAspect =
      active?.textInfo?.pageWidth && active?.textInfo?.pageHeight
        ? active.textInfo.pageWidth / active.textInfo.pageHeight
        : active?.canvas?.width && active?.canvas?.height
          ? active.canvas.width / active.canvas.height
          : 1;
    if (active?.geoPdf?.isGeoPdf) {
      const pairs = geoPdfControlPairs(active.geoPdf, active.pdfPage?.view);
      if (pairs.length >= 2) {
        geoTf =
          pairs.length >= 3
            ? computeAffineTransform(pairs)
            : computeHelmertTransform(pairs[0].planPt, pairs[1].planPt, pairs[0].geoPt, pairs[1].geoPt, { aspect: pageAspect });
        if (geoTf) geoAnchor = planToLatLon(geoTf, 0.5, 0.5) || active.geoPdf.center;
      }
    }

    // Step D: OpenStreetMap (Photon + Nominatim + Overpass) resolution with postcode/municipality/region triangulation
    const resolved = await resolveClosureWithOpenGeo(parsed, {
      onProgress: (m) => setStatus(m),
      regionId: getPreferredRegion(),
      geoAnchor,
    });
    state.lastResolved = resolved;

    // Step E: Apply geographic result (GeoPDF > text/junction endpoints > automatic PDF map-label georeference > center)
    let autoOverlayLabel = '';
    if (resolved.endpoints.length >= 2) {
      let snapped = [...resolved.endpoints];
      if ($('chk-snap-road')?.checked && resolved.endpoints.length === 2) {
        setStatus('Snapper spærret strækning til vejnettet (OSRM)...');
        snapped = await snapPointsToRoadOsrm(resolved.endpoints, resolved.primaryStreet);
      }
      setClosureSegmentsFromPolylines([snapped]);
      redrawUserLines();
      map.fitBounds(L.latLngBounds(state.closurePts), { padding: [55, 55], maxZoom: 16 });
      const mid = state.closurePts[Math.floor(state.closurePts.length / 2)];
      if (mid) setCenter(mid[0], mid[1]);
    } else if (resolved.center) {
      const zoom = resolved.confidence === 'low' ? 13 : 15;
      setCenter(resolved.center.lat, resolved.center.lon, zoom);
    }

    // Step E2: Prioritized, strictly verified automatic overlay (GeoPDF > multi-scale/multi-rot image match > intersection/label RANSAC + extra OCR)
    let overlayAppliedClosure = false;
    if (active && (geoTf || resolved.center)) {
      if (geoTf && !resolved.center && geoAnchor) {
        resolved.center = geoAnchor;
        resolved.method = 'Automatisk GeoPDF';
        resolved.confidence = 'high';
        setCenter(geoAnchor.lat, geoAnchor.lon, 15);
      }
      try {
        const ov = await resolveBestVerifiedOverlay(active, resolved.center || geoAnchor, {
          geoTf,
          parsed,
          resolved,
          allowExtraOcr: true,
          onProgress: (m) => setStatus(m),
        });
        if (ov?.transform) {
          autoOverlayLabel = ov.label;
          // Respect user preference: let a verified overlay automatically place/refine the closure when text only found
          // a road, town, or single junction. For coarse town-to-town ("by-til-by") closures, refine ONLY if 2+ O45 barriers are found!
          const isTownToTown = /^OpenStreetMap by-til-by/i.test(resolved.method || '');
          const hasExactTextClosure = /^(?:Indlejret koordinat|OpenStreetMap husnummer-interval|OpenStreetMap strækning mellem)/i.test(
            resolved.method || ''
          );
          const isImplicitCross = resolved.method === 'OpenStreetMap kort-tværveje';
          const shouldAutoProject =
            ov.kind === 'geopdf' ||
            state.closureSegments.length === 0 ||
            (!hasExactTextClosure && !isTownToTown && ov.confidence === 'high') ||
            (isImplicitCross && ov.confidence === 'high')
              ? true
              : isTownToTown && ov.confidence === 'high'
                ? 'o45-only'
                : false;
          overlayAppliedClosure = await activatePlanOverlay(ov.transform, ov.label, {
            autoProjectCv: shouldAutoProject,
            requireSnap: isImplicitCross && state.closureSegments.length > 0,
          });
        }
      } catch {}
    }

    renderAnalysisBox(parsed, resolved, active, ocrMeta, autoOverlayLabel);

    const lenNote =
      state.closurePts.length >= 2
        ? ` — ${overlayAppliedClosure ? 'overlay + spærring placeret automatisk' : 'spærring tegnet'} (${Math.round(polyLengthM(state.closurePts, state.closurePts[0][0]))} m).`
        : resolved.center
          ? ' — kort centreret. Brug evt. "🎯 2-punkts overlay" eller klik på kortet for den præcise strækning.'
          : ' — brug søgefeltet eller "🎯 2-punkts overlay" for at placere planen.';
    setStatus(`Analyse færdig uden AI (${resolved.method || 'manuel placering'})${lenNote}`);
  } finally {
    if (analyzeBtn) analyzeBtn.disabled = false;
  }
}

function renderAnalysisBox(parsed, resolved, active, ocrMeta, autoOverlayLabel = '') {
  const box = $('analysis-box');
  if (!box) return;
  const badge =
    resolved.confidence === 'high'
      ? '<span class="badge-ok">Høj sikkerhed (deterministisk)</span>'
      : '<span class="badge-warn">Delvis fund — finjustér evt. med overlay/klik</span>';

  const cv = active?.cvResult;
  const cvLine = cv
    ? `<p><strong>Klassisk billed-/vektordetektion:</strong> ${cv.vectorRedCount} røde PDF-vektorer, ${cv.pixelRedCount} HSV-røde linjer, ${cv.o45Candidates.length} O45-klynger, ${(cv.yellowSigns || []).length} gule omkørselsskilte</p>`
    : '';
  const ocrLine = ocrMeta
    ? `<p><strong>Lokal dansk OCR (Tesseract):</strong> sikkerhed ${ocrMeta.confidence} %${ocrMeta.rotationDeg ? ` (roteret ${ocrMeta.rotationDeg}°)` : ''}</p>`
    : '';
  const geoPdfLine = autoOverlayLabel
    ? `<p><strong>Automatisk kort-overlay:</strong> ${escapeHtml(autoOverlayLabel)}</p>`
    : active?.geoPdf?.isGeoPdf
      ? `<p><strong>GeoPDF fundet:</strong> Indlejret georeferering anvendt automatisk</p>`
      : '';
  const betweenLine = parsed.betweenStreets
    ? `<p><strong>Strækning:</strong> ${escapeHtml(parsed.betweenStreets.mainStreet || resolved.primaryStreet)} mellem ${escapeHtml(parsed.betweenStreets.fromStreet)} og ${escapeHtml(parsed.betweenStreets.toStreet)}</p>`
    : parsed.houseNumberRange
      ? `<p><strong>Husnummerinterval:</strong> ${escapeHtml(parsed.houseNumberRange.street)} nr. ${escapeHtml(parsed.houseNumberRange.from)}–${escapeHtml(parsed.houseNumberRange.to)}</p>`
      : '';
  const detourLine = parsed.detourStreets?.length
    ? `<p><strong>Nævnt omkørsel:</strong> ${escapeHtml(parsed.detourStreets.join(', '))}</p>`
    : '';
  const distLine = parsed.distanceMeters
    ? `<p><strong>Nævnt længde:</strong> ca. ${parsed.distanceMeters >= 1000 ? `${(parsed.distanceMeters / 1000).toFixed(1)} km` : `${parsed.distanceMeters} m`}</p>`
    : '';
  const notesLine = resolved.notes?.length
    ? `<p class="muted">${escapeHtml(resolved.notes.join(' '))}</p>`
    : '';

  const muniLine = resolved.municipality
    ? `<p><strong>Kommune:</strong> ${escapeHtml(resolved.municipality)}</p>`
    : '';

  box.innerHTML = `
    <p>${badge} <strong>${escapeHtml(resolved.method || 'Ingen automatisk adresse')}</strong></p>
    <p><strong>Vej / sted:</strong> ${escapeHtml(resolved.primaryStreet || 'Ikke fundet')}${resolved.postcode ? ` · ${escapeHtml(resolved.postcode)} ${escapeHtml(resolved.city)}` : ''}</p>
    ${muniLine}
    ${betweenLine}
    ${distLine}
    ${detourLine}
    ${geoPdfLine}
    ${ocrLine}
    ${cvLine}
    ${notesLine}
  `;
  box.classList.remove('hidden');
}

// --- OpenStreetMap (Photon + Nominatim) Live Search Box ---
let dawaSearchTimer = null;
async function runDawaSearchAutocomplete(query) {
  const q = String(query || '').trim();
  const box = $('dawa-suggestions');
  if (!box) return;
  if (q.length < 2) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  try {
    const items = await searchDanishAutocomplete(q, 7, { regionId: getPreferredRegion() });
    if (!items.length) {
      box.classList.add('hidden');
      return;
    }
    box.innerHTML = items
      .map(
        (it, idx) =>
          `<button type="button" class="suggestion-item" data-dawa-idx="${idx}">${escapeHtml(it.label)}</button>`
      )
      .join('');
    box.classList.remove('hidden');
    box.querySelectorAll('[data-dawa-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = items[Number(btn.getAttribute('data-dawa-idx'))];
        box.classList.add('hidden');
        const input = $('dawa-search-input');
        if (input) input.value = it.label || '';
        setCenter(it.lat, it.lon, 16);
        setStatus(`Centreret på ${it.label}.`);
      });
    });
  } catch {}
}

$('dawa-search-input')?.addEventListener('input', (e) => {
  clearTimeout(dawaSearchTimer);
  dawaSearchTimer = setTimeout(() => runDawaSearchAutocomplete(e.target.value), 220);
});
$('btn-dawa-search')?.addEventListener('click', () => runDawaSearchAutocomplete($('dawa-search-input')?.value || ''));

// --- Bus Route Check (Ruteplan HAFAS — shared-routes.js, same setup & UI as vejarb2) ---
async function checkBusRoutes() {
  setDrawMode('pan');
  if (state.overlayLayer || state.overlayTransform) {
    removePlanOverlay();
  }
  const btn = $('btn-check-routes');
  const origLabel = btn?.textContent || '🔍 Tjek busruter mod Ruteplan';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Tjekker busruter mod Ruteplan...';
  }
  routesLayerGroup.clearLayers();
  routeHighlightLayerGroup.clearLayers();
  stopsLayerGroup.clearLayers();

  const baseRadius = Number($('radius-select')?.value || 2500);
  let centerLat = state.lat;
  let centerLon = state.lon;
  if (state.closurePts.length >= 2) {
    const b = L.latLngBounds(state.closurePts);
    const c = b.getCenter();
    centerLat = c.lat;
    centerLon = c.lng;
  }

  // Automatically expand radius for long road closures (same as vejarb2, up to 7 km)
  let halfSpanM = 0;
  const centerLl = L.latLng(centerLat, centerLon);
  const allSegs = [state.closurePts, ...(state.extraClosureSegments || [])].filter((s) => Array.isArray(s) && s.length >= 2);
  for (const seg of allSegs) {
    for (const pt of seg) {
      const d = centerLl.distanceTo(L.latLng(pt[0], pt[1]));
      if (d > halfSpanM) halfSpanM = d;
    }
  }
  const effectiveRadius = Math.min(7000, Math.max(baseRadius, Math.ceil(halfSpanM + 800)));

  setStatus('Henter stoppesteder, rutevarianter (inkl. skolebusser) og geometri fra Ruteplan...');
  try {
    const payload = {
      lat: centerLat,
      lon: centerLon,
      radius: effectiveRadius,
      closedSegment: state.closurePts,
      extraClosedSegments: state.extraClosureSegments,
      detourSegments: state.detourPts.length >= 2 ? [state.detourPts] : [],
    };
    let data = null;
    // Use local server proxy when running on localhost, else direct browser call (GitHub Pages)
    if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
      try {
        const resp = await fetch('/api/check-routes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (resp.ok) data = await resp.json();
      } catch {}
    }
    if (!data) {
      data = await checkRoutesShared(payload);
    }

    state.lastRouteResult = data;
    renderRoutesResult(data);
    setStatus(
      `Tjek fuldført: ${(data.stops || []).length} stoppesteder og ${(data.routes || []).length} ruter/varianter analyseret.`
    );
  } catch (err) {
    setStatus(`Kunne ikke hente busruter fra Ruteplan: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }
}

function renderRoutesResult(data) {
  stopsLayerGroup.clearLayers();
  routesLayerGroup.clearLayers();
  routeHighlightLayerGroup.clearLayers();

  const routes = Array.isArray(data?.routes) ? data.routes : [];
  const stops = Array.isArray(data?.stops) ? data.stops : [];

  stops.forEach((s) => {
    L.circleMarker([s.lat, s.lon], {
      radius: 6,
      color: '#1d4ed8',
      fillColor: '#3b82f6',
      fillOpacity: 0.9,
      weight: 2,
    })
      .addTo(stopsLayerGroup)
      .bindPopup(`<b>${escapeHtml(s.name)}</b>${Number.isFinite(s.dist) ? `<br/>Afstand: ${escapeHtml(Math.round(s.dist))} m` : ''}`);
  });

  const colors = { direct: '#9333ea', indirect: '#d97706', unaffected: '#15803d' };
  const labels = { direct: 'Direkte berørt', indirect: 'Indirekte / nærhed', unaffected: 'Ikke berørt' };
  const normImpact = (r) => (r.impact === 'direct' || r.impact === 'indirect' ? r.impact : 'unaffected');
  const formatRoutePopup = (r) => {
    const imp = normImpact(r);
    const dir = r.dirTxt || r.direction || '';
    const distM = Number.isFinite(r.minDistClosure) ? Math.round(r.minDistClosure) : Number.isFinite(r.minDistM) ? Math.round(r.minDistM) : null;
    const varTxt = r.variantLabel ? ` (${escapeHtml(r.variantLabel)})` : '';
    return `<b>${escapeHtml(r.lineName)}</b>${dir ? ` → ${escapeHtml(dir)}` : ''}${varTxt}<br/>Status: ${escapeHtml(labels[imp])}${distM !== null ? ` (${escapeHtml(distM)} m)` : ''}`;
  };

  const routeLayers = [];
  const quickChips = [];
  let selectedRoute = null;

  function applyRouteHighlight(targetRoute) {
    routeHighlightLayerGroup.clearLayers();
    selectedRoute = selectedRoute === targetRoute ? null : targetRoute;

    quickChips.forEach(({ chip, impact, lineName }) => {
      const isChipSel = Boolean(
        selectedRoute && normImpact(selectedRoute) === impact && selectedRoute.lineName === lineName
      );
      chip.classList.toggle('selected', isChipSel);
    });

    routeLayers.forEach((entry) => {
      const imp = normImpact(entry.route);
      const isSel = selectedRoute === entry.route;
      if (entry.item) entry.item.classList.toggle('selected', isSel);
      if (!selectedRoute) {
        entry.poly.setStyle({
          weight: imp === 'direct' ? 5 : 3,
          opacity: imp === 'unaffected' ? 0.45 : 0.85,
        });
      } else if (isSel) {
        entry.poly.setStyle({ weight: 7, opacity: 1 });
        L.polyline(entry.pts, {
          color: '#111827',
          weight: 13,
          opacity: 0.55,
          interactive: false,
        }).addTo(routeHighlightLayerGroup);
        L.polyline(entry.pts, {
          color: '#ffffff',
          weight: 10,
          opacity: 0.95,
          interactive: false,
        }).addTo(routeHighlightLayerGroup);
        const topPoly = L.polyline(entry.pts, {
          color: colors[imp],
          weight: 6.5,
          opacity: 1,
        })
          .addTo(routeHighlightLayerGroup)
          .bindPopup(formatRoutePopup(entry.route), { autoPan: false });
        topPoly.on('click', () => applyRouteHighlight(entry.route));
        const viewCenter = map.getCenter();
        let popupLatLng = entry.pts[0];
        let bestD = Infinity;
        for (const p of entry.pts) {
          const d = viewCenter.distanceTo(L.latLng(p[0], p[1]));
          if (d < bestD) {
            bestD = d;
            popupLatLng = p;
          }
        }
        topPoly.openPopup(popupLatLng);
      } else {
        entry.poly.setStyle({ weight: 2.5, opacity: 0.18 });
      }
    });
  }

  // Draw unaffected first so direct routes appear on top
  [...routes].reverse().forEach((r) => {
    const pts = Array.isArray(r.localPoly) ? r.localPoly : Array.isArray(r.polyline) ? r.polyline : [];
    const imp = normImpact(r);
    if (pts.length > 1) {
      const poly = L.polyline(pts, {
        color: colors[imp],
        weight: imp === 'direct' ? 5 : 3,
        opacity: imp === 'unaffected' ? 0.45 : 0.85,
      })
        .addTo(routesLayerGroup)
        .bindPopup(formatRoutePopup(r), { autoPan: false });
      poly.on('click', () => applyRouteHighlight(r));
      routeLayers.push({ route: r, pts, poly, item: null });
    }
  });

  const counts = { direct: 0, indirect: 0, unaffected: 0 };
  const uniqueLines = { direct: new Set(), indirect: new Set(), unaffected: new Set() };
  routes.forEach((r) => {
    const imp = normImpact(r);
    counts[imp]++;
    if (r.lineName) uniqueLines[imp].add(r.lineName);
  });

  const summaryEl = $('results-summary');
  if (summaryEl) {
    summaryEl.innerHTML = '';
    const categories = [
      { key: 'direct', title: 'Direkte berørt' },
      { key: 'indirect', title: 'Indirekte / nær' },
      { key: 'unaffected', title: 'Ikke berørt' },
    ];
    categories.forEach(({ key, title }) => {
      const col = document.createElement('div');
      col.className = 'summary-col';

      const pill = document.createElement('div');
      pill.className = `summary-pill ${key}`;
      const num = document.createElement('strong');
      num.textContent = String(counts[key]);
      pill.appendChild(num);
      pill.appendChild(document.createTextNode(title));
      col.appendChild(pill);

      const colBox = document.createElement('div');
      colBox.className = `quick-routes-col ${key}`;
      const sortedLines = [...uniqueLines[key]].sort((a, b) =>
        a.localeCompare(b, 'da', { numeric: true, sensitivity: 'base' })
      );

      if (!sortedLines.length) {
        const empty = document.createElement('span');
        empty.className = 'quick-route-empty';
        empty.textContent = '—';
        colBox.appendChild(empty);
      } else {
        sortedLines.forEach((lineName) => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `quick-route-chip ${key}`;
          chip.textContent = lineName;
          chip.title = `Vis ${lineName} på kortet`;
          chip.addEventListener('click', () => {
            const targetRoute = routes.find((r) => normImpact(r) === key && r.lineName === lineName);
            if (!targetRoute) return;
            const layerMatch = routeLayers.find((x) => x.route === targetRoute);
            if (layerMatch) applyRouteHighlight(targetRoute);
          });
          quickChips.push({ chip, impact: key, lineName });
          colBox.appendChild(chip);
        });
      }

      col.appendChild(colBox);
      summaryEl.appendChild(col);
    });
  }

  const list = $('results-list');
  if (list) {
    list.innerHTML = '';
    if (!routes.length) {
      list.innerHTML = '<p class="muted">Ingen faste busruter fundet inden for søgeradius.</p>';
    }
    routes.forEach((r) => {
      const imp = normImpact(r);
      const dir = r.dirTxt || r.direction || '';
      const distM = Number.isFinite(r.minDistClosure) ? Math.round(r.minDistClosure) : Number.isFinite(r.minDistM) ? Math.round(r.minDistM) : null;
      const item = document.createElement('div');
      item.className = `route-item ${imp}`;
      const variantBadge = r.variantLabel
        ? `<span class="route-variant-tag">${escapeHtml(r.variantLabel)}</span>`
        : '';
      const stopsHtml = Array.isArray(r.contextStops) && r.contextStops.length
        ? `<div class="route-stops">${escapeHtml(r.contextStops.join(' → '))}</div>`
        : '';

      item.innerHTML = `
        <div class="route-top">
          <span class="route-name">${escapeHtml(r.lineName)}${dir ? ` → ${escapeHtml(dir)}` : ''}${variantBadge}</span>
          <span class="badge ${imp}">${escapeHtml(labels[imp])}${distM !== null ? ` (${escapeHtml(distM)} m)` : ''}</span>
        </div>
        ${stopsHtml}
      `;
      const match = routeLayers.find((x) => x.route === r);
      if (match) match.item = item;
      item.addEventListener('click', () => {
        if (match) applyRouteHighlight(r);
      });
      list.appendChild(item);
    });
  }

  const resultsCard = $('results-card');
  if (resultsCard) {
    resultsCard.classList.remove('hidden');
    requestAnimationFrame(() => {
      resultsCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

$('btn-copy-report')?.addEventListener('click', async () => {
  if (!state.lastRouteResult) return;
  const labels = { direct: 'DIREKTE BERØRT', indirect: 'INDIREKTE / NÆR', unaffected: 'IKKE BERØRT' };
  const extraInfo = $('extra-info-input')?.value.trim() || '';
  const streetInfo = state.lastResolved?.primaryStreet
    ? `${state.lastResolved.primaryStreet}${state.lastResolved.city ? `, ${state.lastResolved.city}` : ''}`
    : '';
  const lines = [
    `Vejarbejde rutetjek (${state.lat.toFixed(6)}, ${state.lon.toFixed(6)})`,
    streetInfo ? `Spærring: ${streetInfo}` : '',
    extraInfo ? `Yderligere info: ${extraInfo}` : '',
    '',
    ...(state.lastRouteResult.routes || []).map((r) => {
      const imp = r.impact === 'direct' || r.impact === 'indirect' ? r.impact : 'unaffected';
      const dir = r.dirTxt || r.direction || '';
      const distM = Number.isFinite(r.minDistClosure) ? Math.round(r.minDistClosure) : Number.isFinite(r.minDistM) ? Math.round(r.minDistM) : '?';
      const varTxt = r.variantLabel ? ` [${r.variantLabel}]` : '';
      return `- [${labels[imp]}] ${r.lineName}${dir ? ` → ${dir}` : ''}${varTxt} (afstand: ${distM} m)`;
    }),
  ].filter((x) => x !== '');
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    setStatus('Rapport kopieret til udklipsholder.');
  } catch (err) {
    setStatus(`Kunne ikke kopiere rapport: ${err.message}`, true);
  }
});

// --- Local Case Saving & ZIP Export (IndexedDB + shared-zip.js) ---
function openCasesDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CASES_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CASES_IDB_STORE)) {
        db.createObjectStore(CASES_IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPutBlob(key, blob) {
  const db = await openCasesDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CASES_IDB_STORE, 'readwrite');
    tx.objectStore(CASES_IDB_STORE).put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetBlob(key) {
  const db = await openCasesDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CASES_IDB_STORE, 'readonly');
    const req = tx.objectStore(CASES_IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbClearAll() {
  const db = await openCasesDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CASES_IDB_STORE, 'readwrite');
    tx.objectStore(CASES_IDB_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function loadSavedCases() {
  try {
    const raw = localStorage.getItem(CASES_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function updateSavedCountUI() {
  const list = loadSavedCases();
  const el = $('saved-count-label');
  if (el) el.textContent = `${list.length} gemte sager lokalt`;
}

async function saveCurrentCase() {
  const list = loadSavedCases();
  const attachments = [];
  const usedKeys = new Set();

  for (const p of state.plans) {
    if (!p.rawFile || usedKeys.has(p.rawFileKey)) continue;
    const safeMime = getSafeRawPreviewMime(p.rawFile.type, p.rawFileName);
    if (!safeMime) continue;
    try {
      await idbPutBlob(p.rawFileKey, p.rawFile);
      usedKeys.add(p.rawFileKey);
      attachments.push({ key: p.rawFileKey, fileName: p.rawFileName, mime: safeMime });
    } catch (err) {
      setStatus(`Kunne ikke gemme vedhæftet fil "${p.rawFileName}" i browseren: ${err.message}`, true);
      return;
    }
  }

  const record = {
    id: `case_${Date.now()}`,
    savedAt: new Date().toISOString(),
    note: ($('case-note-input')?.value || '').trim(),
    street: state.lastResolved?.primaryStreet || '',
    postcode: state.lastResolved?.postcode || '',
    city: state.lastResolved?.city || '',
    center: { lat: state.lat, lon: state.lon },
    closurePts: state.closurePts,
    extraClosureSegments: state.extraClosureSegments,
    detourPts: state.detourPts,
    overlayTransform: state.overlayTransform,
    attachments,
  };

  list.push(record);
  while (list.length > MAX_SAVED_CASES) list.shift();
  localStorage.setItem(CASES_STORAGE_KEY, JSON.stringify(list));
  updateSavedCountUI();
  setStatus(`Sag gemt lokalt (${attachments.length} vedhæftet fil(er)).`);
}

async function exportSavedCasesZip() {
  const list = loadSavedCases();
  if (!list.length) {
    setStatus('Der er ingen gemte sager at eksportere endnu.', true);
    return;
  }
  const encoder = new TextEncoder();
  const usedNames = new Set();
  const entries = [];
  const exportRecords = [];

  for (const rec of list) {
    const outAtts = [];
    for (const att of rec.attachments || []) {
      const blob = await idbGetBlob(att.key);
      if (!blob) continue;
      const safeName = sanitizeAttachmentZipName(att.fileName, att.mime, usedNames);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      entries.push({ name: `filer/${safeName}`, data: bytes });
      outAtts.push({ fileName: safeName, mime: att.mime, zipPath: `filer/${safeName}` });
    }
    exportRecords.push({ ...rec, attachments: outAtts });
  }

  const jsonBytes = encoder.encode(JSON.stringify(exportRecords, null, 2));
  entries.unshift({ name: 'sager.json', data: jsonBytes });

  const zipBytes = buildZipBytes(entries);
  const blob = new Blob([zipBytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `vejarb-klassisk-sager-${new Date().toISOString().slice(0, 10)}.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  setStatus(`Eksporterede ${list.length} sag(er) som ZIP.`);
}

// --- Settings Dialog ---
function openSettingsDialog() {
  const input = $('df-token-input');
  if (input) input.value = getDataforsyningenToken();
  const regSel = $('region-select');
  if (regSel) regSel.value = getPreferredRegion();
  $('settings-dialog')?.showModal();
}

$('btn-settings')?.addEventListener('click', openSettingsDialog);
$('btn-close-settings')?.addEventListener('click', () => $('settings-dialog')?.close());
$('btn-save-settings')?.addEventListener('click', () => {
  const token = ($('df-token-input')?.value || '').trim();
  if (token) localStorage.setItem(DF_TOKEN_STORAGE, token);
  else localStorage.removeItem(DF_TOKEN_STORAGE);
  dfWmsCache.clear();
  const regVal = $('region-select')?.value || 'nordjylland';
  localStorage.setItem(REGION_STORAGE, regVal);
  $('settings-dialog')?.close();
  // Refresh active basemap so new token takes effect immediately
  setBasemap(state.activeBasemap);
  setStatus(
    token
      ? 'Indstillinger gemt lokalt (inkl. søgeområde og Dataforsyningen-token).'
      : 'Indstillinger gemt lokalt (søgeområde opdateret).'
  );
});

// --- Event Wiring ---
const dropzone = $('dropzone');
dropzone?.addEventListener('click', (e) => {
  if (e.target.closest('button') || e.target.closest('#preview-thumb-wrap')) return;
  $('file-input')?.click();
});
dropzone?.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone?.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer?.files?.length) addPlanFiles(e.dataTransfer.files);
});
$('file-input')?.addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (files.length) addPlanFiles(files);
});
document.addEventListener('paste', (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const files = items.filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (files.length) addPlanFiles(files);
});

$('preview-thumb-wrap')?.addEventListener('click', (e) => {
  e.stopPropagation();
  setSplitCompare(!state.isSplitCompare);
});
$('btn-split-compare')?.addEventListener('click', (e) => {
  e.stopPropagation();
  setSplitCompare(!state.isSplitCompare);
});
$('btn-add-more-plans')?.addEventListener('click', (e) => {
  e.stopPropagation();
  $('file-input')?.click();
});
$('btn-open-tab')?.addEventListener('click', openUploadedInNewTab);
$('btn-open-tab-split')?.addEventListener('click', openUploadedInNewTab);
$('btn-clear-file')?.addEventListener('click', (e) => {
  e.stopPropagation();
  clearAllPlans();
});
$('btn-clear-extra-info')?.addEventListener('click', () => {
  const el = $('extra-info-input');
  if (el) {
    el.value = '';
    el.focus();
  }
});

$('btn-close-split')?.addEventListener('click', () => setSplitCompare(false));
$('btn-split-prev')?.addEventListener('click', () => selectActivePlan(state.activePlanIdx - 1));
$('btn-split-next')?.addEventListener('click', () => selectActivePlan(state.activePlanIdx + 1));
$('btn-plan-zoom-in')?.addEventListener('click', () => {
  planZoom = Math.min(MAX_PLAN_ZOOM, planZoom * 1.35);
  applyPlanCompareTransform();
});
$('btn-plan-zoom-out')?.addEventListener('click', () => {
  planZoom = Math.max(0.5, planZoom / 1.35);
  applyPlanCompareTransform();
});
$('btn-plan-rotate')?.addEventListener('click', () => rotatePlanCompare(90));
$('btn-plan-zoom-reset')?.addEventListener('click', resetPlanCompareView);

$('btn-auto-overlay')?.addEventListener('click', runAutoOverlayAlignment);
$('btn-auto-overlay-split')?.addEventListener('click', runAutoOverlayAlignment);
$('btn-start-calibrate')?.addEventListener('click', startCalibration);
$('btn-start-calibrate-split')?.addEventListener('click', startCalibration);
$('btn-recalibrate')?.addEventListener('click', startCalibration);
$('btn-cancel-calib')?.addEventListener('click', cancelCalibration);
$('btn-remove-overlay')?.addEventListener('click', () => {
  removePlanOverlay();
  setStatus('Skilteplan-overlay fjernet fra kortet.');
});
$('btn-project-cv')?.addEventListener('click', projectDetectedCvToMap);
$('btn-nudge-left')?.addEventListener('click', () => nudgeActiveOverlay({ dxFrac: -0.015 }));
$('btn-nudge-right')?.addEventListener('click', () => nudgeActiveOverlay({ dxFrac: 0.015 }));
$('btn-nudge-up')?.addEventListener('click', () => nudgeActiveOverlay({ dyFrac: -0.015 }));
$('btn-nudge-down')?.addEventListener('click', () => nudgeActiveOverlay({ dyFrac: 0.015 }));
$('btn-nudge-shrink')?.addEventListener('click', () => nudgeActiveOverlay({ scaleFactor: 0.98 }));
$('btn-nudge-grow')?.addEventListener('click', () => nudgeActiveOverlay({ scaleFactor: 1.02 }));

$('overlay-opacity')?.addEventListener('input', (e) => {
  const pct = Number(e.target.value);
  state.overlayOpacity = pct / 100;
  const valEl = $('overlay-opacity-val');
  if (valEl) valEl.textContent = `${pct}%`;
  state.overlayLayer?.setOpacity(state.overlayOpacity);
});

$('btn-analyze-classic')?.addEventListener('click', () => runClassicAnalysis({ forceOcr: false }));
$('btn-force-ocr')?.addEventListener('click', () => runClassicAnalysis({ forceOcr: true }));
$('btn-check-routes')?.addEventListener('click', checkBusRoutes);
$('btn-save-case')?.addEventListener('click', saveCurrentCase);
$('btn-export-zip')?.addEventListener('click', exportSavedCasesZip);
$('btn-clear-saved')?.addEventListener('click', async () => {
  localStorage.removeItem(CASES_STORAGE_KEY);
  try {
    await idbClearAll();
  } catch {}
  updateSavedCountUI();
  setStatus('Alle lokalt gemte sager er slettet.');
});

// Split stage wheel, drag & calibration click handling
const planStage = $('plan-compare-stage');
if (planStage) {
  planStage.addEventListener(
    'wheel',
    (e) => {
      if (!state.isSplitCompare) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const prevZoom = planZoom;
      planZoom = Math.max(0.5, Math.min(MAX_PLAN_ZOOM, planZoom * factor));
      const rect = planStage.getBoundingClientRect();
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      const ratio = planZoom / prevZoom;
      planPanX = cx - (cx - planPanX) * ratio;
      planPanY = cy - (cy - planPanY) * ratio;
      applyPlanCompareTransform();
    },
    { passive: false }
  );
  planStage.addEventListener('pointerdown', (e) => {
    planPointerMoved = false;
    planDragStart = { x: e.clientX - planPanX, y: e.clientY - planPanY, sx: e.clientX, sy: e.clientY };
    planStage.classList.add('is-dragging');
    planStage.setPointerCapture(e.pointerId);
  });
  planStage.addEventListener('pointermove', (e) => {
    if (!planDragStart) return;
    if (Math.hypot(e.clientX - planDragStart.sx, e.clientY - planDragStart.sy) > 4) {
      planPointerMoved = true;
    }
    planPanX = e.clientX - planDragStart.x;
    planPanY = e.clientY - planDragStart.y;
    applyPlanCompareTransform();
  });
  planStage.addEventListener('pointerup', (e) => {
    const wasClick = !planPointerMoved;
    planDragStart = null;
    planStage.classList.remove('is-dragging');
    schedulePlanHiresRender(60);
    if (wasClick && state.calib.active && (state.calib.step === 1 || state.calib.step === 3)) {
      const norm = screenClientToPlanNorm(e.clientX, e.clientY);
      if (norm) handleCalibrationPlanClick(norm);
    }
  });
  planStage.addEventListener('pointercancel', () => {
    planDragStart = null;
    planStage.classList.remove('is-dragging');
    schedulePlanHiresRender(60);
  });
}

window.addEventListener('resize', () => {
  if (state.isSplitCompare) applyPlanCompareTransform();
});

document.addEventListener('keydown', (e) => {
  if (!state.isSplitCompare || $('settings-dialog')?.open) return;
  const inText = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '');
  if (e.key === 'Escape') {
    if (state.calib.active) cancelCalibration();
    else setSplitCompare(false);
  } else if (!inText && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'r' || e.key === 'R')) {
    e.preventDefault();
    rotatePlanCompare(90);
  } else if (state.plans.length > 1 && !inText) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectActivePlan(state.activePlanIdx - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      selectActivePlan(state.activePlanIdx + 1);
    }
  }
});

initTheme();
updateSavedCountUI();
