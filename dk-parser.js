// Dansk regelbaseret tekst-, adresse- og strækningsparser + DAWA / Overpass-opslag (100 % uden AI)

const DAWA_BASE = 'https://api.dataforsyningen.dk';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getSafeRawPreviewMime(mimeType = '', fileName = '') {
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const name = String(fileName || '').trim().toLowerCase();
  if (/\.(?:svgz?|xhtml|html?|xml|js|mjs)$/i.test(name)) return null;
  if (mime === 'application/pdf') return 'application/pdf';
  if (mime === 'image/png') return 'image/png';
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'image/jpeg';
  if (mime === 'image/webp') return 'image/webp';
  if (!mime || mime === 'application/octet-stream') {
    if (/\.pdf$/i.test(name)) return 'application/pdf';
    if (/\.png$/i.test(name)) return 'image/png';
    if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
    if (/\.webp$/i.test(name)) return 'image/webp';
  }
  return null;
}

export function isSafePreviewDataUrl(url) {
  return /^data:(?:application\/pdf|image\/(?:png|jpeg|webp));base64,[A-Za-z0-9+/=\s]+$/i.test(String(url || '').trim());
}

// Convert ETRS89 / UTM Zone 32N (EPSG:25832 — standard in Danish GIS/CAD plans) to WGS84 lat/lon
export function utm32ToLatLon(easting, northing) {
  const x = Number(easting) - 500000.0;
  const y = Number(northing);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (easting < 400000 || easting > 950000 || northing < 6000000 || northing > 6450000) return null;

  const a = 6378137.0;
  const f = 1 / 298.257222101;
  const k0 = 0.9996;
  const e2 = 2 * f - f * f;
  const ePrime2 = e2 / (1 - e2);
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));

  const M = y / k0;
  const mu = M / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 * e2 * e2) / 256));

  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * Math.pow(e1, 3)) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * Math.pow(e1, 4)) / 32) * Math.sin(4 * mu) +
    ((151 * Math.pow(e1, 3)) / 96) * Math.sin(6 * mu) +
    ((1097 * Math.pow(e1, 4)) / 512) * Math.sin(8 * mu);

  const sinPhi1 = Math.sin(phi1);
  const cosPhi1 = Math.cos(phi1);
  const tanPhi1 = Math.tan(phi1);

  const N1 = a / Math.sqrt(1 - e2 * sinPhi1 * sinPhi1);
  const T1 = tanPhi1 * tanPhi1;
  const C1 = ePrime2 * cosPhi1 * cosPhi1;
  const R1 = (a * (1 - e2)) / Math.pow(1 - e2 * sinPhi1 * sinPhi1, 1.5);
  const D = x / (N1 * k0);

  const latRad =
    phi1 -
    ((N1 * tanPhi1) / R1) *
      ((D * D) / 2 -
        ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ePrime2) * Math.pow(D, 4)) / 24 +
        ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ePrime2 - 3 * C1 * C1) * Math.pow(D, 6)) / 720);

  const lon0Rad = (9 * Math.PI) / 180; // UTM Zone 32 central meridian = 9°E
  const lonRad =
    lon0Rad +
    (D -
      ((1 + 2 * T1 + C1) * Math.pow(D, 3)) / 6 +
      ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ePrime2 + 24 * T1 * T1) * Math.pow(D, 5)) / 120) /
      cosPhi1;

  const lat = (latRad * 180) / Math.PI;
  const lon = (lonRad * 180) / Math.PI;
  if (lat < 54.4 || lat > 58.0 || lon < 7.8 || lon > 15.5) return null;
  return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
}

export function extractCoordsFromText(text) {
  const s = String(text || '');
  // 1. WGS84 decimal degrees in Denmark (54.5..57.9 N, 7.9..15.4 E)
  const wgs = s.match(/(5[4-7][.,]\d{3,7})\s*[,;/\s]+\s*(?:[ØE]\s*)?(1?[0-5][.,]\d{3,7}|[89][.,]\d{3,7})/i);
  if (wgs) {
    const lat = parseFloat(wgs[1].replace(',', '.'));
    const lon = parseFloat(wgs[2].replace(',', '.'));
    if (lat >= 54.4 && lat <= 58.0 && lon >= 7.8 && lon <= 15.5) {
      return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)), source: 'WGS84' };
    }
  }
  // 2. Danish UTM32N coordinates (E: 440000..900000, N: 6040000..6410000)
  const utm = s.match(
    /(?:E|X|Øst(?:ing)?)[\s:=]*([4-9]\d{5}(?:[.,]\d+)?)\s*[,;/\s]+(?:N|Y|Nord(?:ing)?)[\s:=]*(6[0-4]\d{5}(?:[.,]\d+)?)/i
  );
  if (utm) {
    const pt = utm32ToLatLon(parseFloat(utm[1].replace(',', '.')), parseFloat(utm[2].replace(',', '.')));
    if (pt) return { ...pt, source: 'UTM32N' };
  }
  return null;
}

export function extractMentionedDistanceMeters(text) {
  const s = String(text || '');
  if (!s) return 0;
  let maxM = 0;
  const kmRe = /(?:^|[^\d.,:])(\d{1,2}(?:[.,]\d{1,2})?)\s*(?:km|kilometer)(?![a-zæøå/])/gi;
  let m;
  while ((m = kmRe.exec(s)) !== null) {
    const val = parseFloat(m[1].replace(',', '.'));
    if (Number.isFinite(val)) {
      const meters = Math.round(val * 1000);
      if (meters >= 100 && meters <= 10000 && meters > maxM) maxM = meters;
    }
  }
  const mRe = /(?:^|[^\d.,:])(\d{3,5}|\d\.\d{3})\s*(?:meter|m)(?![a-zæøå/]|\.[a-zæøå])/gi;
  while ((m = mRe.exec(s)) !== null) {
    const val = parseInt(m[1].replace(/\./g, ''), 10);
    if (Number.isFinite(val) && val >= 100 && val <= 10000 && val > maxM) {
      maxM = val;
    }
  }
  return maxM;
}

const ROAD_SUFFIXES =
  '(?:vej|vejen|gade|gaden|all[eé]|all[eé]en|v[æa]nget|v[æa]nge|toften|toft|stien|sti|torv|torvet|plads|pladsen|bakken|bakke|parken|park|boulevard|str[æa]de|gyde|marken|mark|engen|eng|lunden|lund|skovvej|h[øo]j|have|haven|k[æa]r|dal|dalen|holm|holmen|ager|bjerg|b[æa]k|mose|krog|krogen|huse|byvej|landevej|hovedgade|ringvej|omfartsvej|bro|kaj|s[øo]vej|m[øo]llevej|kirkevej|skolevej|stationsvej|jernbanegade)';

const STREET_WORD_RE = new RegExp(
  `\\b((?:(?:Gl\\.|Gammel|Ny|Nørre|Sønder|Øster|Vester|Store|Lille|Sankt|Sct\\.)\\s+)?[A-ZÆØÅ][a-zæøåéüö\\-]{1,28}${ROAD_SUFFIXES})\\b`,
  'g'
);

const NOISE_STREET_WORDS = new Set([
  'blindvej',
  'omkørselsvej',
  'adgangsvej',
  'sidevej',
  'hovedvej',
  'landevej',
  'kommunevej',
  'privatvej',
  'byvej',
  'motorvej',
  'motortrafikvej',
  'gangsti',
  'cykelsti',
  'skolevej',
  'kørevej',
  'arbejdsvej',
  'tilkørselsvej',
  'udkørselsvej',
  'spærretvej',
  'lukketvej',
  'gennemkørsel',
]);

function normalizeStreetToken(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/^[.,;:\-–—\s]+|[.,;:\-–—\s]+$/g, '')
    .trim();
}

function isLikelyNoiseStreet(name) {
  const clean = normalizeStreetToken(name).toLowerCase().replace(/\s+/g, '');
  if (clean.length < 4) return true;
  if (NOISE_STREET_WORDS.has(clean)) return true;
  if (/^(?:skilteplan|afmærkning|spærring|omkørsel|arbejdsområde|vejarbejde|etape|bilag|tegning)/i.test(clean)) {
    return true;
  }
  return false;
}

function stripContractorLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  const contractorRe =
    /\b(?:udført af|entreprenør|rådgiver|bygherre|cvr|tlf\.?|telefon|e-?mail|www\.|saferoad|ncc|arkil|munck|colas|peab|ramboell|rambøll|cowi|niras|sweco|a\/s|aps)\b/i;
  for (const line of lines) {
    if (contractorRe.test(line)) continue;
    kept.push(line);
  }
  // If filtering removed almost everything, keep original text
  const joined = kept.join('\n').trim();
  return joined.length >= 12 ? joined : String(text || '');
}

function extractPostcodesWithCities(text) {
  const out = [];
  const seen = new Set();
  const s = String(text || '');
  // Match Danish postcode 1000..9990 optionally followed by a Danish city name
  const re = /(?:^|[^\d.,:-])([1-9]\d{3})(?!\d)(?:\s+([A-ZÆØÅ][a-zæøåéüö\-]+(?:\s+[A-ZÆØÅ][a-zæøåéüö\-]+)?))?(?![.,]\d)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const code = Number(m[1]);
    // Skip obvious years (1990..2099) unless explicitly paired with a Danish city word
    const cityRaw = (m[2] || '').trim();
    const stopCity = /^(?:og|eller|til|fra|ved|i|på|med|for|af|den|det|kl|ca|kr|m|km|del|etape|rev|bilag)$/i;
    const city = cityRaw && !stopCity.test(cityRaw.split(/\s+/)[0]) ? cityRaw : '';
    if (code >= 1980 && code <= 2099 && !city) continue;
    if (code < 1000 || code > 9990) continue;
    const key = String(code);
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ postcode: key, city });
    } else if (city) {
      const existing = out.find((x) => x.postcode === key);
      if (existing && !existing.city) existing.city = city;
    }
  }
  return out;
}

function extractFileNameHints(fileName) {
  const base = String(fileName || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\(\d+\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return { streets: [], postcodes: [] };
  // Restore simple Danish ASCII substitutions in filenames (ae/oe/aa only as fallback candidate)
  const streets = [];
  const postcodes = extractPostcodesWithCities(base);
  for (const m of base.matchAll(STREET_WORD_RE)) {
    const candidate = normalizeStreetToken(m[1]);
    if (!isLikelyNoiseStreet(candidate)) streets.push(candidate);
  }
  return { streets: [...new Set(streets)], postcodes };
}

export function parseDanishClosureText(rawText, fileName = '') {
  const original = String(rawText || '').trim();
  const filtered = stripContractorLines(original);
  const fnHints = extractFileNameHints(fileName);

  const coords = extractCoordsFromText(original);
  const distanceMeters = extractMentionedDistanceMeters(original);

  // Postcodes: prefer filtered text, then filename hints, then unfiltered text
  let postcodes = extractPostcodesWithCities(filtered);
  if (!postcodes.length && fnHints.postcodes.length) postcodes = fnHints.postcodes;
  if (!postcodes.length) postcodes = extractPostcodesWithCities(original);

  // Municipality
  const muniMatch = original.match(/\b([A-ZÆØÅ][a-zæøå\-]+(?:\s+[A-ZÆØÅ][a-zæøå\-]+)?)\s+Kommune\b/i);
  const municipality = muniMatch ? `${muniMatch[1]} Kommune` : '';

  // Detour mentions (separate from closed streets!)
  const detourStreets = [];
  const detourRe = /(?:omkørsel|omkørselsrute|omkøres|omlægges)\s+(?:via|ad|over|gennem)\s+([^\n.;]+)/gi;
  for (const dm of filtered.matchAll(detourRe)) {
    for (const sm of dm[1].matchAll(STREET_WORD_RE)) {
      const st = normalizeStreetToken(sm[1]);
      if (!isLikelyNoiseStreet(st)) detourStreets.push(st);
    }
  }
  const detourSet = new Set(detourStreets.map((s) => s.toLowerCase()));

  // House number intervals:
  // "Bredgade mellem nr. 10 og 24", "Bredgade nr. 10-24", "Bredgade 10 til 24", "ud for Bredgade 14"
  let houseNumberRange = null;
  const rangePatterns = [
    new RegExp(
      `(${STREET_WORD_RE.source})\\s+(?:mellem\\s+)?(?:nr\\.?|husnr\\.?)?\\s*(\\d{1,3}[A-Za-z]?)\\s*(?:og|til|[-–—])\\s*(?:nr\\.?\\s*)?(\\d{1,3}[A-Za-z]?)\\b`,
      'i'
    ),
    new RegExp(
      `(?:mellem\\s+)?(?:nr\\.?|husnr\\.?)\\s*(\\d{1,3}[A-Za-z]?)\\s*(?:og|til|[-–—])\\s*(?:nr\\.?\\s*)?(\\d{1,3}[A-Za-z]?)\\s+(?:på\\s+)?(${STREET_WORD_RE.source})`,
      'i'
    ),
  ];
  const mRange1 = filtered.match(rangePatterns[0]);
  if (mRange1 && !isLikelyNoiseStreet(mRange1[1])) {
    houseNumberRange = {
      street: normalizeStreetToken(mRange1[1]),
      from: mRange1[3].toUpperCase(),
      to: mRange1[4].toUpperCase(),
    };
  } else {
    const mRange2 = filtered.match(rangePatterns[1]);
    if (mRange2 && !isLikelyNoiseStreet(mRange2[3])) {
      houseNumberRange = {
        street: normalizeStreetToken(mRange2[3]),
        from: mRange2[1].toUpperCase(),
        to: mRange2[2].toUpperCase(),
      };
    }
  }

  let singleHouseNumber = null;
  if (!houseNumberRange) {
    const singleRe = new RegExp(`(${STREET_WORD_RE.source})\\s+(?:nr\\.?\\s*)?(\\d{1,3}[A-Za-z]?)(?!\\d)(?!\\s*(?:km|m\\b|meter|%|kr))`, 'i');
    const ms = filtered.match(singleRe);
    if (ms && !isLikelyNoiseStreet(ms[1])) {
      singleHouseNumber = {
        street: normalizeStreetToken(ms[1]),
        number: ms[3].toUpperCase(),
      };
    }
  }

  // Between two cross streets:
  // "Gislumvej (er spærret ...) mellem Svoldrupvej og Herredsvej" / "fra Svoldrupvej til Herredsvej"
  let betweenStreets = null;
  const betweenRe = new RegExp(
    `(?:mellem|fra)\\s+(?:krydset\\s+(?:ved\\s+)?)?(?:ved\\s+)?(${STREET_WORD_RE.source})\\s+(?:og|til)\\s+(?:krydset\\s+(?:ved\\s+)?)?(?:ved\\s+)?(${STREET_WORD_RE.source})`,
    'i'
  );
  const mb = filtered.match(betweenRe);
  if (mb && !isLikelyNoiseStreet(mb[1]) && !isLikelyNoiseStreet(mb[3])) {
    const fromStreet = normalizeStreetToken(mb[1]);
    const toStreet = normalizeStreetToken(mb[3]);
    // Try to find the main street right before the "mellem/fra" clause
    const beforeClause = filtered.slice(0, mb.index);
    const beforeStreets = [...beforeClause.matchAll(STREET_WORD_RE)]
      .map((x) => normalizeStreetToken(x[1]))
      .filter((s) => !isLikelyNoiseStreet(s) && s.toLowerCase() !== fromStreet.toLowerCase() && s.toLowerCase() !== toStreet.toLowerCase());
    const mainStreet = beforeStreets.length ? beforeStreets[beforeStreets.length - 1] : fnHints.streets[0] || '';
    betweenStreets = { mainStreet, fromStreet, toStreet };
  }

  // Explicit intersections: "krydset X / Y", "X & Y", "X / Y"
  const junctions = [];
  const juncRe = new RegExp(
    `(${STREET_WORD_RE.source})\\s*(?:\\/|&|\\bog\\b|-)\\s*(${STREET_WORD_RE.source})`,
    'gi'
  );
  for (const jm of filtered.matchAll(juncRe)) {
    const a = normalizeStreetToken(jm[1]);
    const b = normalizeStreetToken(jm[3]);
    if (isLikelyNoiseStreet(a) || isLikelyNoiseStreet(b)) continue;
    if (a.toLowerCase() === b.toLowerCase()) continue;
    // Skip if this exact pair is already the from/to pair of betweenStreets
    if (
      betweenStreets &&
      ((betweenStreets.fromStreet.toLowerCase() === a.toLowerCase() && betweenStreets.toStreet.toLowerCase() === b.toLowerCase()) ||
        (betweenStreets.fromStreet.toLowerCase() === b.toLowerCase() && betweenStreets.toStreet.toLowerCase() === a.toLowerCase()))
    ) {
      continue;
    }
    junctions.push([a, b]);
  }

  // Gather ranked street candidates (excluding pure detour streets unless nothing else exists)
  const counts = new Map();
  const addStreet = (name, weight = 1) => {
    const norm = normalizeStreetToken(name);
    if (isLikelyNoiseStreet(norm)) return;
    const key = norm.toLowerCase();
    const prev = counts.get(key) || { name: norm, score: 0 };
    prev.score += weight;
    counts.set(key, prev);
  };

  if (houseNumberRange?.street) addStreet(houseNumberRange.street, 8);
  if (singleHouseNumber?.street) addStreet(singleHouseNumber.street, 6);
  if (betweenStreets?.mainStreet) addStreet(betweenStreets.mainStreet, 8);
  for (const s of fnHints.streets) addStreet(s, 5);

  // Boost explicitly labelled streets in title blocks ("Spærret vej: ...", "Adresse: ...", "Vej: ...")
  const labelRe = /(?:spærret\s+vej|adresse|vejnavn|vej|strækning|sted|projekt)\s*:\s*([^\n]+)/gi;
  for (const lm of filtered.matchAll(labelRe)) {
    for (const sm of lm[1].matchAll(STREET_WORD_RE)) {
      addStreet(sm[1], 5);
    }
  }

  for (const sm of filtered.matchAll(STREET_WORD_RE)) {
    const st = normalizeStreetToken(sm[1]);
    if (!isLikelyNoiseStreet(st)) {
      addStreet(st, detourSet.has(st.toLowerCase()) ? 0.5 : 2);
    }
  }

  const streetCandidates = [...counts.values()]
    .sort((a, b) => b.score - a.score)
    .map((x) => x.name);

  // Extract date strings for display
  const dates = [...new Set((original.match(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g) || []).slice(0, 6))];

  const primaryStreet =
    houseNumberRange?.street ||
    betweenStreets?.mainStreet ||
    singleHouseNumber?.street ||
    streetCandidates.find((s) => !detourSet.has(s.toLowerCase())) ||
    streetCandidates[0] ||
    '';

  return {
    primaryStreet,
    streetCandidates: streetCandidates.slice(0, 12),
    postcodes,
    postcode: postcodes[0]?.postcode || '',
    city: postcodes[0]?.city || '',
    municipality,
    houseNumberRange,
    singleHouseNumber,
    betweenStreets,
    junctions: junctions.slice(0, 6),
    detourStreets: [...new Set(detourStreets)],
    distanceMeters,
    coords,
    dates,
    fileNameHints: fnHints,
  };
}

// --- DAWA API (Danmarks Adressers Web API — gratis, CORS-åben, nul API-nøgle) ---

async function fetchJsonSafe(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function dawaLookupPostnr(postcode) {
  const pc = String(postcode || '').trim();
  if (!/^[1-9]\d{3}$/.test(pc)) return null;
  const data = await fetchJsonSafe(`${DAWA_BASE}/postnumre/${encodeURIComponent(pc)}`);
  if (!data?.nr) return null;
  const center = Array.isArray(data.visueltcenter) ? data.visueltcenter : null;
  return {
    postcode: data.nr,
    city: data.navn || '',
    kommuner: Array.isArray(data.kommuner) ? data.kommuner.map((k) => ({ kode: k.kode, navn: k.navn })) : [],
    lat: center ? Number(center[1]) : null,
    lon: center ? Number(center[0]) : null,
  };
}

export async function dawaValidateStreet(streetName, { postcode = '', kommunekode = '' } = {}) {
  const q = normalizeStreetToken(streetName);
  if (!q) return null;
  const buildUrl = (useFilter, fuzzy) => {
    const p = new URLSearchParams({ q, per_side: '8' });
    if (fuzzy) p.set('fuzzy', '');
    if (useFilter && postcode) p.set('postnr', postcode);
    if (useFilter && kommunekode) p.set('kommunekode', kommunekode);
    return `${DAWA_BASE}/vejnavne?${p.toString()}`;
  };
  let items = (await fetchJsonSafe(buildUrl(true, false))) || [];
  if (!items.length) items = (await fetchJsonSafe(buildUrl(true, true))) || [];
  if (!items.length && (postcode || kommunekode)) {
    items = (await fetchJsonSafe(buildUrl(false, false))) || [];
  }
  if (!Array.isArray(items) || !items.length) return null;
  // Prefer exact case-insensitive match
  const exact = items.find((i) => String(i.navn || '').toLowerCase() === q.toLowerCase());
  const best = exact || items[0];
  return {
    navn: best.navn,
    postnumre: Array.isArray(best.postnumre) ? best.postnumre.map((p) => p.nr) : [],
    kommuner: Array.isArray(best.kommuner) ? best.kommuner.map((k) => k.kode) : [],
  };
}

export async function dawaLookupHouseAddress(streetName, houseNo, { postcode = '' } = {}) {
  const st = normalizeStreetToken(streetName);
  const nr = String(houseNo || '').trim().toUpperCase();
  if (!st || !nr) return null;
  const params = new URLSearchParams({ vejnavn: st, husnr: nr, struktur: 'mini', per_side: '5' });
  if (postcode) params.set('postnr', postcode);
  let items = await fetchJsonSafe(`${DAWA_BASE}/adgangsadresser?${params.toString()}`);
  if (!Array.isArray(items) || !items.length) {
    // Fallback to fuzzy q search
    const qp = new URLSearchParams({ q: `${st} ${nr}${postcode ? ' ' + postcode : ''}`, fuzzy: '', struktur: 'mini', per_side: '5' });
    items = await fetchJsonSafe(`${DAWA_BASE}/adgangsadresser?${qp.toString()}`);
  }
  if (!Array.isArray(items) || !items.length) return null;
  const hit = items.find((it) => Number.isFinite(Number(it.y)) && Number.isFinite(Number(it.x)));
  if (!hit) return null;
  return {
    lat: Number(Number(hit.y).toFixed(6)),
    lon: Number(Number(hit.x).toFixed(6)),
    label: hit.betegnelse || `${hit.vejnavn || st} ${hit.husnr || nr}, ${hit.postnr || postcode} ${hit.postnrnavn || ''}`.trim(),
    postcode: hit.postnr || postcode,
    city: hit.postnrnavn || '',
  };
}

export async function dawaLookupStreetCenter(streetName, { postcode = '' } = {}) {
  const st = normalizeStreetToken(streetName);
  if (!st) return null;
  // Query access addresses on the street (gives reliable geographic points along the street)
  const params = new URLSearchParams({ vejnavn: st, struktur: 'mini', per_side: '40' });
  if (postcode) params.set('postnr', postcode);
  let items = await fetchJsonSafe(`${DAWA_BASE}/adgangsadresser?${params.toString()}`);
  if ((!Array.isArray(items) || !items.length) && postcode) {
    params.delete('postnr');
    items = await fetchJsonSafe(`${DAWA_BASE}/adgangsadresser?${params.toString()}`);
  }
  if (!Array.isArray(items) || !items.length) return null;
  const pts = items
    .map((it) => ({
      lat: Number(it.y),
      lon: Number(it.x),
      postcode: it.postnr || '',
      city: it.postnrnavn || '',
      navn: it.vejnavn || st,
    }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  if (!pts.length) return null;
  const avgLat = pts.reduce((a, p) => a + p.lat, 0) / pts.length;
  const avgLon = pts.reduce((a, p) => a + p.lon, 0) / pts.length;
  return {
    lat: Number(avgLat.toFixed(6)),
    lon: Number(avgLon.toFixed(6)),
    navn: pts[0].navn,
    postcode: pts[0].postcode,
    city: pts[0].city,
    sampleCount: pts.length,
  };
}

// --- Overpass API: Exact street-to-street intersection lookup ---

function distMetersSimple(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function escapeOverpassRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function findOsmIntersection(streetA, streetB, nearLat, nearLon, radiusM = 6000) {
  const a = normalizeStreetToken(streetA);
  const b = normalizeStreetToken(streetB);
  if (!a || !b || !Number.isFinite(nearLat) || !Number.isFinite(nearLon)) return null;

  const q = `[out:json][timeout:8];
(
  way(around:${radiusM},${nearLat.toFixed(5)},${nearLon.toFixed(5)})["highway"]["name"~"^${escapeOverpassRegex(a)}$",i];
  way(around:${radiusM},${nearLat.toFixed(5)},${nearLon.toFixed(5)})["highway"]["name"~"^${escapeOverpassRegex(b)}$",i];
);
out body geom;`;

  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  let data = null;
  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      const resp = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `data=${encodeURIComponent(q)}`,
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (resp.ok) {
        data = await resp.json();
        if (Array.isArray(data?.elements) && data.elements.length) break;
      }
    } catch {}
  }

  const ways = (data?.elements || []).filter((e) => e.type === 'way' && Array.isArray(e.geometry));
  const waysA = ways.filter((w) => String(w.tags?.name || '').toLowerCase() === a.toLowerCase());
  const waysB = ways.filter((w) => String(w.tags?.name || '').toLowerCase() === b.toLowerCase());
  if (!waysA.length || !waysB.length) return null;

  // 1. Look for shared OSM node ID first
  const nodesA = new Map();
  for (const w of waysA) {
    (w.nodes || []).forEach((nid, i) => {
      const g = w.geometry[i];
      if (g) nodesA.set(nid, { lat: g.lat, lon: g.lon });
    });
  }
  const shared = [];
  for (const w of waysB) {
    (w.nodes || []).forEach((nid, i) => {
      if (nodesA.has(nid)) {
        const g = w.geometry[i] || nodesA.get(nid);
        shared.push({ lat: g.lat, lon: g.lon });
      }
    });
  }
  if (shared.length) {
    const avgLat = shared.reduce((s, p) => s + p.lat, 0) / shared.length;
    const avgLon = shared.reduce((s, p) => s + p.lon, 0) / shared.length;
    return { lat: Number(avgLat.toFixed(6)), lon: Number(avgLon.toFixed(6)), label: `${a} & ${b}` };
  }

  // 2. Fallback: closest pair of nodes within 40 m (e.g. separated by roundabout or dual carriageway)
  let bestPair = null;
  let bestD = Infinity;
  for (const wa of waysA) {
    for (const ga of wa.geometry) {
      for (const wb of waysB) {
        for (const gb of wb.geometry) {
          const d = distMetersSimple(ga, gb);
          if (d < bestD) {
            bestD = d;
            bestPair = { lat: (ga.lat + gb.lat) / 2, lon: (ga.lon + gb.lon) / 2 };
          }
        }
      }
    }
  }
  if (bestPair && bestD <= 45) {
    return { lat: Number(bestPair.lat.toFixed(6)), lon: Number(bestPair.lon.toFixed(6)), label: `${a} & ${b}` };
  }
  return null;
}

// --- Full deterministic location resolution pipeline (zero AI) ---

export async function resolveClosureWithDawa(parsed, { onProgress } = {}) {
  const report = (msg) => {
    if (typeof onProgress === 'function') onProgress(msg);
  };

  let postcode = parsed.postcode || '';
  let city = parsed.city || '';
  let kommunekode = '';
  let postInfo = null;

  if (postcode) {
    report(`Validerer postnummer ${postcode} i DAWA...`);
    postInfo = await dawaLookupPostnr(postcode);
    if (postInfo) {
      city = postInfo.city || city;
      kommunekode = postInfo.kommuner?.[0]?.kode || '';
    }
  }

  // Validate primary street via DAWA (corrects minor OCR typos!)
  let validatedPrimary = parsed.primaryStreet || '';
  if (validatedPrimary) {
    report(`Validerer vejnavn "${validatedPrimary}" i DAWA...`);
    const v = await dawaValidateStreet(validatedPrimary, { postcode, kommunekode });
    if (v?.navn) {
      validatedPrimary = v.navn;
      if (!postcode && v.postnumre?.length === 1) {
        postcode = v.postnumre[0];
        postInfo = await dawaLookupPostnr(postcode);
        city = postInfo?.city || city;
      }
    }
  }

  const result = {
    method: '',
    confidence: 'low',
    postcode,
    city,
    primaryStreet: validatedPrimary,
    center: null,
    endpoints: [],
    labels: [],
    notes: [],
  };

  // Strategy 1: House number interval (e.g. "Bredgade mellem nr. 10 og 24")
  if (parsed.houseNumberRange) {
    const st = validatedPrimary || parsed.houseNumberRange.street;
    report(`Slår husnumre ${st} nr. ${parsed.houseNumberRange.from} og ${parsed.houseNumberRange.to} op i DAWA...`);
    const [pA, pB] = await Promise.all([
      dawaLookupHouseAddress(st, parsed.houseNumberRange.from, { postcode }),
      dawaLookupHouseAddress(st, parsed.houseNumberRange.to, { postcode }),
    ]);
    if (pA && pB) {
      result.method = 'DAWA husnummer-interval';
      result.confidence = 'high';
      result.postcode = pA.postcode || postcode;
      result.city = pA.city || city;
      result.endpoints = [
        [pA.lat, pA.lon],
        [pB.lat, pB.lon],
      ];
      result.center = { lat: (pA.lat + pB.lat) / 2, lon: (pA.lon + pB.lon) / 2 };
      result.labels = [pA.label, pB.label];
      return result;
    }
  }

  // Strategy 2: Between two cross streets (e.g. "Gislumvej mellem Svoldrupvej og Herredsvej")
  if (parsed.betweenStreets && (validatedPrimary || parsed.betweenStreets.mainStreet)) {
    const mainSt = validatedPrimary || parsed.betweenStreets.mainStreet;
    report(`Slår "${mainSt}" og tværvejene op i DAWA og OpenStreetMap...`);
    const [vFrom, vTo, streetCenter] = await Promise.all([
      dawaValidateStreet(parsed.betweenStreets.fromStreet, { postcode, kommunekode }),
      dawaValidateStreet(parsed.betweenStreets.toStreet, { postcode, kommunekode }),
      dawaLookupStreetCenter(mainSt, { postcode }),
    ]);
    const fromName = vFrom?.navn || parsed.betweenStreets.fromStreet;
    const toName = vTo?.navn || parsed.betweenStreets.toStreet;
    const anchorLat = streetCenter?.lat ?? postInfo?.lat;
    const anchorLon = streetCenter?.lon ?? postInfo?.lon;

    if (Number.isFinite(anchorLat) && Number.isFinite(anchorLon)) {
      const [jA, jB] = await Promise.all([
        findOsmIntersection(mainSt, fromName, anchorLat, anchorLon, 8000),
        findOsmIntersection(mainSt, toName, anchorLat, anchorLon, 8000),
      ]);
      if (jA && jB) {
        result.method = 'DAWA + OpenStreetMap-kryds';
        result.confidence = 'high';
        result.postcode = streetCenter?.postcode || postcode;
        result.city = streetCenter?.city || city;
        result.endpoints = [
          [jA.lat, jA.lon],
          [jB.lat, jB.lon],
        ];
        result.center = { lat: (jA.lat + jB.lat) / 2, lon: (jA.lon + jB.lon) / 2 };
        result.labels = [jA.label, jB.label];
        return result;
      }
      if (jA || jB) {
        const hit = jA || jB;
        result.method = 'DAWA + enkelt OpenStreetMap-kryds';
        result.confidence = 'medium';
        result.center = { lat: hit.lat, lon: hit.lon };
        result.labels = [hit.label];
        result.notes.push('Kun ét af de to kryds blev fundet automatisk — finjustér strækningen på kortet eller via 2-punkts overlay.');
        return result;
      }
    }
  }

  // Strategy 3: Single house number (e.g. "Kirkegade 12")
  if (parsed.singleHouseNumber) {
    const st = validatedPrimary || parsed.singleHouseNumber.street;
    report(`Slår ${st} ${parsed.singleHouseNumber.number} op i DAWA...`);
    const hit = await dawaLookupHouseAddress(st, parsed.singleHouseNumber.number, { postcode });
    if (hit) {
      result.method = 'DAWA adresseopslag';
      result.confidence = 'medium';
      result.postcode = hit.postcode || postcode;
      result.city = hit.city || city;
      result.center = { lat: hit.lat, lon: hit.lon };
      result.labels = [hit.label];
      result.notes.push('Enkelt husnummer fundet — tegn spærringens udstrækning eller kalibrér skilteplanen med 2-punkts overlay.');
      return result;
    }
  }

  // Strategy 4: Explicit street intersection (e.g. "Kirkegade / Egevej")
  if (parsed.junctions?.length) {
    const [rawA, rawB] = parsed.junctions[0];
    const [vA, vB] = await Promise.all([
      dawaValidateStreet(rawA, { postcode, kommunekode }),
      dawaValidateStreet(rawB, { postcode, kommunekode }),
    ]);
    const nameA = vA?.navn || rawA;
    const nameB = vB?.navn || rawB;
    const sc = await dawaLookupStreetCenter(nameA, { postcode });
    const anchorLat = sc?.lat ?? postInfo?.lat;
    const anchorLon = sc?.lon ?? postInfo?.lon;
    if (Number.isFinite(anchorLat) && Number.isFinite(anchorLon)) {
      report(`Finder krydset ${nameA} & ${nameB} i OpenStreetMap...`);
      const j = await findOsmIntersection(nameA, nameB, anchorLat, anchorLon, 8000);
      if (j) {
        result.method = 'DAWA + OpenStreetMap-kryds';
        result.confidence = 'medium';
        result.postcode = sc?.postcode || postcode;
        result.city = sc?.city || city;
        result.center = { lat: j.lat, lon: j.lon };
        result.labels = [j.label];
        return result;
      }
    }
  }

  // Strategy 5: Direct GPS / UTM coordinates found in document
  if (parsed.coords) {
    result.method = `Indlejret koordinat (${parsed.coords.source})`;
    result.confidence = 'medium';
    result.center = { lat: parsed.coords.lat, lon: parsed.coords.lon };
    result.labels = [`${parsed.coords.lat}, ${parsed.coords.lon}`];
    return result;
  }

  // Strategy 6: Street center via DAWA
  if (validatedPrimary) {
    report(`Slår vejcentrum for "${validatedPrimary}" op i DAWA...`);
    const sc = await dawaLookupStreetCenter(validatedPrimary, { postcode });
    if (sc) {
      result.method = 'DAWA vejopslag';
      result.confidence = 'medium';
      result.postcode = sc.postcode || postcode;
      result.city = sc.city || city;
      result.center = { lat: sc.lat, lon: sc.lon };
      result.labels = [`${sc.navn}${sc.postcode ? ', ' + sc.postcode + ' ' + sc.city : ''}`];
      result.notes.push('Vejens område er fundet — brug "2-punkts kort-overlay" eller klik direkte på kortet for præcis spærringsstrækning.');
      return result;
    }
  }

  // Strategy 7: Postcode center via DAWA
  if (postInfo && Number.isFinite(postInfo.lat) && Number.isFinite(postInfo.lon)) {
    result.method = 'DAWA postnummer-centrum';
    result.confidence = 'low';
    result.center = { lat: postInfo.lat, lon: postInfo.lon };
    result.labels = [`${postInfo.postcode} ${postInfo.city}`];
    result.notes.push('Kun postnummer blev genkendt — brug "2-punkts kort-overlay" eller manuel tegning for at placere spærringen.');
    return result;
  }

  result.notes.push('Ingen kendt dansk adresse/vej fundet i teksten — brug søgefeltet eller 2-punkts kort-overlay.');
  return result;
}
