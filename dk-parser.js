// Dansk regelbaseret tekst-, adresse- og strækningsparser + åben geokodning (Photon + Nominatim + Overpass, 100 % uden AI eller token)

const PHOTON_BASE = 'https://photon.komoot.io/api/';
const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/search';
const DK_BBOX = '7.8,54.4,15.5,58.0';

export const SEARCH_REGIONS = {
  dk: {
    id: 'dk',
    label: 'Hele Danmark',
    bbox: [7.8, 54.4, 15.5, 58.0],
    center: null,
  },
  nordjylland: {
    id: 'nordjylland',
    label: 'Nordjylland (NT)',
    bbox: [8.15, 56.55, 11.25, 57.78],
    center: { lat: 57.05, lon: 9.85 },
  },
  midtjylland: {
    id: 'midtjylland',
    label: 'Midtjylland (Midttrafik)',
    bbox: [8.05, 55.65, 10.95, 56.75],
    center: { lat: 56.16, lon: 9.55 },
  },
  syddanmark: {
    id: 'syddanmark',
    label: 'Syddanmark (Sydtrafik / FynBus)',
    bbox: [8.05, 54.72, 10.95, 55.85],
    center: { lat: 55.35, lon: 9.45 },
  },
  sjaelland: {
    id: 'sjaelland',
    label: 'Sjælland (Movia)',
    bbox: [10.85, 54.55, 12.65, 56.05],
    center: { lat: 55.35, lon: 11.75 },
  },
  hovedstaden: {
    id: 'hovedstaden',
    label: 'Hovedstaden (Movia / BAT)',
    bbox: [11.8, 55.5, 15.2, 56.18],
    center: { lat: 55.72, lon: 12.48 },
  },
};

export function isPointInRegion(pt, regionId = 'dk') {
  const reg = SEARCH_REGIONS[regionId];
  if (!reg || reg.id === 'dk' || !pt) return true;
  const [minLon, minLat, maxLon, maxLat] = reg.bbox;
  return pt.lat >= minLat && pt.lat <= maxLat && pt.lon >= minLon && pt.lon <= maxLon;
}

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

  const lon0Rad = (9 * Math.PI) / 180;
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
  const wgs = s.match(/(5[4-7][.,]\d{3,7})\s*[,;/\s]+\s*(?:[ØE]\s*)?(1?[0-5][.,]\d{3,7}|[89][.,]\d{3,7})/i);
  if (wgs) {
    const lat = parseFloat(wgs[1].replace(',', '.'));
    const lon = parseFloat(wgs[2].replace(',', '.'));
    if (lat >= 54.4 && lat <= 58.0 && lon >= 7.8 && lon <= 15.5) {
      return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)), source: 'WGS84' };
    }
  }
  const utm = s.match(
    /(?:E|X|Øst(?:ing)?)[\s:=]*([4-9]\d{5}(?:[.,]\d+)?)\s*[,;/\s]+(?:N|Y|Nord(?:ing)?)[\s:=]*(6[0-4]\d{5}(?:[.,]\d+)?)/i
  );
  if (utm) {
    const pt = utm32ToLatLon(parseFloat(utm[1].replace(',', '.')), parseFloat(utm[2].replace(',', '.')));
    if (pt) return { ...pt, source: 'UTM32N' };
  }
  return null;
}

export function extractMapScaleFromText(text) {
  const s = String(text || '');
  if (!s) return null;
  // Match explicit map scale like "1 : 25000", "1:20.000", "Målforhold 1:5000", "1 : 15 000"
  // Reject clock times like "1:30:00" or small ratios like "1:10" by requiring 250 <= denom <= 100000
  const candidates = [];
  for (const m of s.matchAll(/(?:målforhold|målestok|skala|scale)?[^\d]{0,6}\b1\s*[:]\s*(\d{1,3}(?:[.\s]\d{3})+|\d{3,6})(?!\s*:)/gi)) {
    const rawNum = m[1].replace(/[.\s]/g, '');
    const denom = Number(rawNum);
    if (!Number.isFinite(denom) || denom < 250 || denom > 100000) continue;
    const hasLabel = /målforhold|målestok|skala|scale/i.test(m[0]);
    candidates.push({ denom, score: (hasLabel ? 10 : 0) + (denom % 500 === 0 || denom % 250 === 0 ? 5 : 0) });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].denom;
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
  '(?:vej|vejen|gade|gaden|all[eé]|all[eé]en|v[æa]nget|v[æa]nge|vangen|vang|toften|toft|stien|sti|torv|torvet|plads|pladsen|bakken|bakke|parken|park|boulevard|str[æa]de|gyde|marken|mark|engen|eng|lunden|lund|skovvej|h[øo]j|have|haven|k[æa]r|dal|dalen|holm|holmen|ager|bjerg|b[æa]k|mose|krog|krogen|huse|byvej|landevej|hovedgade|ringvej|omfartsvej|bro|kaj|s[øo]vej|m[øo]llevej|kirkevej|skolevej|stationsvej|jernbanegade|gr[øo]ningen)';

// Standalone road-type second words in Danish directional two-word street names (e.g. "Sønder Alle", "Nørre Allé", "Store Torv", "Gl. Landevej", "Ndr Truevej", "Sdr. Ringvej")
const DIR_PREFIXES =
  '(?:Gl(?:\\.|(?=\\s))|Gammel|Ny|Nye|Nørre|Nordre|Ndr(?:\\.|(?=\\s))|Sønder|Søndre|Sdr(?:\\.|(?=\\s))|Øster|Østre|Vester|Vestre|Store|Lille|Sankt|Sct(?:\\.|(?=\\s))|Skt(?:\\.|(?=\\s)))';
const STANDALONE_ROAD_TYPES =
  '(?:all[eé]en|all[eé]|boulevard|gade|gaden|landevej|ringvej|omfartsvej|hovedgade|str[æa]de|torvet|torv|pladsen|plads|parken|park|vej|vejen|vang|vangen|v[æa]nge|v[æa]nget|bro|kaj)';

// Unicode-safe word boundary for Danish letters (JS \b fails before Æ/Ø/Å and clipped "Ørebrovej" -> "rebrovej"!)
const DK_WB_START = '(?<![A-Za-zÆØÅæøå0-9])';
const DK_WB_END = '(?![A-Za-zÆØÅæøå0-9])';

const STREET_WORD_RE = new RegExp(
  `${DK_WB_START}((?:(?:${DIR_PREFIXES}\\s*)?(?:[A-ZÆØÅ][a-zæøåéüö\\-]{1,28}|[A-ZÆØÅ]{2,28})${ROAD_SUFFIXES}|${DIR_PREFIXES}\\s*${STANDALONE_ROAD_TYPES}))${DK_WB_END}`,
  'gi'
);

// Official Danish postal towns whose names happen to end in weak road suffixes (-bro, -ager, -bjerg, -lund, -bæk, -holm, -dal, -høj)
// so they are recognized as cities/places rather than outranking real street names.
const DANISH_WEAK_SUFFIX_TOWNS = new Set([
  'hobro',
  'aabybro',
  'åbybro',
  'holstebro',
  'bjerringbro',
  'bækmarksbro',
  'rødkærsbro',
  'mariager',
  'nørager',
  'broager',
  'esbjerg',
  'vestbjerg',
  'højbjerg',
  'solbjerg',
  'dronninglund',
  'charlottenlund',
  'albertslund',
  'skovlund',
  'toftlund',
  'holbæk',
  'vedbæk',
  'humlebæk',
  'hornbæk',
  'ålbæk',
  'aalbæk',
  'skærbæk',
  'hørsholm',
  'bornholm',
  'sindal',
  'ishøj',
  'brønshøj',
]);

// Case-sensitive Danish multi-word person/title and genitive streets (e.g. "Johs. Nielsens Vej", "Dr. Ingrids Vej", "Nordens Alle", "Kongens Gade")
const MULTI_WORD_ROAD_RE = new RegExp(
  `${DK_WB_START}((?:(?:[A-ZÆØÅ][a-zæøå]{0,5}\\.\\s+){1,2}|[A-ZÆØÅ][a-zæøå]{2,16}\\s+)?[A-ZÆØÅ][a-zæøå]{2,18}s\\s+(?:Vej|Vejen|Gade|Gaden|All[eé]|All[eé]en|Boulevard|Plads|Torv|Park|Bakke|Str[æa]de|Vænge|Toft))${DK_WB_END}`,
  'g'
);

const GENITIVE_STOP_FIRST = new Set([
  'deres',
  'vores',
  'hans',
  'hendes',
  'dets',
  'dens',
  'byens',
  'landets',
  'kommunens',
  'statens',
  'arbejdets',
  'bussens',
  'rutens',
  'planens',
  'etapens',
  'områdets',
  'skolens',
  'vejens',
  'gadens',
  'pladsens',
  'dagens',
  'årets',
  'ugens',
]);

const STRICT_ROAD_SUFFIX_RE = /(?:vej|vejen|gade|gaden|all[eé]|all[eé]en|v[æa]nget|v[æa]nge|toften|stien|boulevard|str[æa]de|gyde)$/i;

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
  'geodanmark',
  'danmark',
  'nordjylland',
  'midtjylland',
  'syddanmark',
  'sjælland',
  'hovedstaden',
  'trafikselskab',
]);

function normalizeStreetToken(s) {
  let raw = String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/^[.,;:\-–—\s]+|[.,;:\-–—\s]+$/g, '')
    // Insert missing space after Danish directional/title abbreviations like "SDR.Ringvej" -> "Sdr. Ringvej"
    .replace(/\b(Gl|Sdr|Ndr|Sct|Skt|Dr)\.([A-ZÆØÅa-zæøå])/gi, (_, abbr, ch) => `${abbr[0].toUpperCase()}${abbr.slice(1).toLowerCase()}. ${ch}`)
    .trim();
  // Convert ALL-CAPS title-block street names (e.g. "LYNGBRO", "VILDSUNDVEJ") to Title Case
  if (raw && raw === raw.toUpperCase() && /[A-ZÆØÅ]{3,}/.test(raw)) {
    raw = raw.toLowerCase().replace(/(^|[\s-])([a-zæøå])/g, (_, sep, ch) => sep + ch.toUpperCase());
  }
  return raw;
}

function isLikelyNoiseStreet(name) {
  const norm = normalizeStreetToken(name);
  const clean = norm.toLowerCase().replace(/\s+/g, '');
  if (clean.length < 4) return true;
  if (NOISE_STREET_WORDS.has(clean) || clean.includes('geodanmark')) return true;
  if (/^(?:skilteplan|afmærkning|spærring|omkørsel|arbejdsområde|vejarbejde|etape|bilag|tegning)/i.test(clean)) {
    return true;
  }
  // Reject 2-word generic possessive phrases like "Byens Gade", "Kommunens Vej"
  const spaceParts = norm.split(/\s+/);
  if (spaceParts.length === 2 && GENITIVE_STOP_FIRST.has(spaceParts[0].toLowerCase())) {
    return true;
  }
  // Reject hyphenated town-to-town ranges whose second part is a known Danish town ending in a weak suffix (e.g. "Valsgaard-Hobro")
  const hyphenParts = norm.split('-').map((p) => p.trim()).filter(Boolean);
  if (hyphenParts.length >= 2) {
    const lastSeg = hyphenParts[hyphenParts.length - 1].toLowerCase();
    if (DANISH_WEAK_SUFFIX_TOWNS.has(lastSeg) && !STRICT_ROAD_SUFFIX_RE.test(lastSeg)) {
      return true;
    }
  }
  return false;
}

// Count real non-town street candidates (excludes demoted weak-suffix towns like "Dronninglund"/"Hobro" when gating tiled OCR)
export function countRealStreets(parsed) {
  const list = Array.isArray(parsed?.streetCandidates) ? parsed.streetCandidates : [];
  return list.filter((s) => !DANISH_WEAK_SUFFIX_TOWNS.has(String(s || '').toLowerCase()) || STRICT_ROAD_SUFFIX_RE.test(s)).length;
}

// Repair common Tesseract Danish OCR corruptions of trailing "-vej" ("ve;", "ve)", "ve:", "ve]")
export function fixDanishOcrRoadTypos(text) {
  return String(text || '').replace(
    /([A-Za-zÆØÅæøå]{3,})(ve)[;:)\]]+(?![A-Za-zÆØÅæøå])/gi,
    (_, stem, ve) => `${stem}${ve}${ve === 'VE' ? 'J' : 'j'}`
  );
}

function stripContractorLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  const contractorRe =
    /\b(?:udført af|udskrevet af|tegnet af|oprettet af|godkendt af|udarbejdet af|lavet af|entreprenør|rådgiver|bygherre|cvr|tlf\.?|telefon|mobil|e-?mail|mail\.?:|www\.|kontaktperson|vores reference|jeres reference|park og trafik|vej og park|teknik og miljø|saferoad|ncc|arkil|munck|colas|peab|ramboell|rambøll|cowi|niras|sweco|a\/s|aps)\b/i;
  for (const line of lines) {
    if (contractorRe.test(line)) continue;
    kept.push(line);
  }
  const joined = kept.join('\n').trim();
  return joined.length >= 12 ? joined : String(text || '');
}

function extractPostcodesWithCities(text, { fromFilename = false } = {}) {
  const out = [];
  const seen = new Set();
  // Strip scale ratios ("1 : 5000", "1:7500"), 8-digit phone numbers ("9776 2206"), and project/grave IDs before scanning postcodes
  const s = String(text || '')
    .replace(/\b1\s*:\s*\d{3,5}\b/g, ' ')
    .replace(/(?:tlf\.?|telefon|mobil|fax|cvr|graveområde|sagsnr\.?|ref\.?|id)\s*[:.]?\s*[\d\s\-]{4,14}/gi, ' ')
    .replace(/\b\d{4}[ \t]+\d{4}\b/g, ' ');
  // Match Danish postcode 1000..9990 optionally followed on the SAME LINE by a Danish city name (Title Case or ALL CAPS)
  const re =
    /(?:^|[^\d.,:-])([1-9]\d{3})(?!\d)(?:[ \t]+([A-ZÆØÅ][A-Za-zÆØÅæøåéüö\-]+(?:[ \t]+[A-ZÆØÅ][A-Za-zÆØÅæøåéüö\-]+)?))?(?![.,]\d)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const code = Number(m[1]);
    // 1975..1999 and 2001..2099 are never valid Danish postcodes (only 2000 Frederiksberg exists in 20xx) — always years!
    if ((code >= 1975 && code <= 1999) || (code >= 2001 && code <= 2099)) continue;
    if (code < 1000 || code > 9990) continue;
    const cityRaw = (m[2] || '').trim();
    const firstWord = cityRaw.split(/\s+/)[0] || '';
    // Danish municipal road codes in CAD title blocks look like "1234 HOVEDVEJ" / "4910 SKOLEGADE":
    // if the word immediately after the 4-digit code ends in a strict road suffix (never a city like Nørager/Hobro),
    // treat it as a road code, NOT a postcode!
    if (firstWord.length >= 5 && STRICT_ROAD_SUFFIX_RE.test(firstWord)) continue;
    const stopCity = /^(?:og|eller|til|fra|ved|i|på|med|for|af|den|det|kl|ca|kr|m|km|del|etape|rev|bilag|uge|stk|skt)$/i;
    const city = cityRaw && !stopCity.test(firstWord) ? normalizeStreetToken(cityRaw) : '';
    if (code === 2000 && !/frederiksberg/i.test(city)) continue;
    // Inner Copenhagen single-street postcodes (1000..1799) collide constantly with OCR numbers/IDs unless paired with "København" or in filename
    if (code >= 1000 && code <= 1799 && !fromFilename && !/k[øo]benhavn/i.test(city)) continue;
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
    .replace(/\s*\(\+\d+\s*kort\)\s*/gi, ' ')
    .replace(/\.[^.]+$/, '')
    // Strip UUIDs (e.g. "1cc4d760-7bab-4abb-9be3-3d356be428f2") so hex chunks never leak as city/place hints!
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/[_]+/g, ' ')
    .replace(/\(\d+\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return { streets: [], postcodes: [], placeWords: [] };

  // Capitalize standalone lowercase tokens (e.g. "randersvej.pdf" -> "Randersvej") so street matching works regardless of filename casing
  const titleized = base.replace(/(?<![A-Za-zÆØÅæøå0-9])([a-zæøå])([a-zæøå]{3,})/g, (_, a, b) => a.toUpperCase() + b);
  const streets = [];
  const postcodes = extractPostcodesWithCities(titleized, { fromFilename: true });
  for (const m of titleized.matchAll(STREET_WORD_RE)) {
    const candidate = normalizeStreetToken(m[1]);
    if (DANISH_WEAK_SUFFIX_TOWNS.has(candidate.toLowerCase())) continue;
    if (!isLikelyNoiseStreet(candidate)) streets.push(candidate);
  }
  for (const m of titleized.matchAll(MULTI_WORD_ROAD_RE)) {
    const candidate = normalizeStreetToken(m[1]);
    if (!isLikelyNoiseStreet(candidate)) streets.push(candidate);
  }
  // Extract non-street place words from filename (e.g. "Hadsund", "Hobro", "Gatten", "Fjerritslev", "Aabybro")
  const fnStop =
    /^(?:skilteplan|afmærkning|afmaerkning|afmærkningsplan|omkørsel|omkoersel|omkørselsplan|busomkørsel|busomkoersel|tilladelse|spærring|spaerring|spærret|spaerret|etape|etapeplan|del|bilag|tegning|oversigt|oversigtsplan|situationsplan|midlertidig|midlertidigt|vejprojekt|trafikudmelding|rev|indsat|billede|kort|cykelløb|by|night|samt|grønt|groent|område|omraade|mellem|fra|til|og|af|ved|for|vedr|i|på|med|nord|syd|øst|oest|vest|busruter|afspærring|afspaerring|pdf|png|jpg)$/i;
  const streetWordSet = new Set(
    streets.flatMap((s) => s.toLowerCase().split(/\s+/).filter(Boolean))
  );
  const dirOrRoadWordRe = new RegExp(`^(?:gl\\.?|ndr\\.?|sdr\\.?|sct\\.?|skt\\.?|gammel|ny|nye|nørre|nordre|sønder|søndre|øster|østre|vester|vestre|store|lille|sankt|${STANDALONE_ROAD_TYPES})$`, 'i');
  const placeWords = [];
  for (const tok of titleized.split(/[\s,\-/–]+/)) {
    const clean = tok.replace(/^[^A-Za-zÆØÅæøå]+|[^A-Za-zÆØÅæøå]+$/g, '');
    if (clean.length < 4 || /\d/.test(clean)) continue;
    if (fnStop.test(clean)) continue;
    if (streetWordSet.has(clean.toLowerCase()) || STRICT_ROAD_SUFFIX_RE.test(clean) || dirOrRoadWordRe.test(clean)) continue;
    placeWords.push(clean);
  }
  return { streets: [...new Set(streets)], postcodes, placeWords: [...new Set(placeWords)] };
}

export function parseDanishClosureText(rawText, fileName = '') {
  const original = fixDanishOcrRoadTypos(String(rawText || '').trim());
  const filtered = stripContractorLines(original);
  const fnHints = extractFileNameHints(fileName);

  const coords = extractCoordsFromText(original);
  const distanceMeters = extractMentionedDistanceMeters(original);
  const mapScale = extractMapScaleFromText(original);

  // Prefer explicit filename postcode/city when present (avoids municipal letterhead postcodes like 9510 Arden on a Hadsund permit!)
  let postcodes = fnHints.postcodes.length ? fnHints.postcodes : extractPostcodesWithCities(filtered);
  if (!postcodes.length) postcodes = extractPostcodesWithCities(original);
  const fnCityHint = fnHints.placeWords?.[0] || '';
  // If filename specifies a different city than the letterhead postcode (e.g. "Storegade, Hadsund" vs letterhead "9510 Arden"),
  // prefer the filename city and drop the conflicting letterhead postcode!
  if (fnCityHint && postcodes.length && postcodes[0].city && postcodes[0].city.toLowerCase() !== fnCityHint.toLowerCase() && !fnHints.postcodes.length) {
    postcodes = [];
  }

  // Match Danish municipality in either Title Case or ALL CAPS ("MORSØ KOMMUNE", "Rebild Kommune")
  const muniMatch = original.match(/\b([A-ZÆØÅ][A-Za-zÆØÅæøå\-]+(?:[ \t]+[A-ZÆØÅ][A-Za-zÆØÅæøå\-]+)?)[ \t]+Kommune\b/i);
  const municipality = muniMatch ? `${normalizeStreetToken(muniMatch[1])} Kommune` : '';

  const detourStreets = [];
  const detourPatterns = [
    /(?:omk[øoae]rs[aei1l]s?[a-zæøå]{0,14}|omkøres|omlægges)\s+(?:via|ad|over|gennem)[.:,\s]{1,6}([^\n;]{3,160})/gi,
    /(?:bussen|busserne|trafikken|rute\s+\w+(?:\s+og\s+rute\s+\w+)?)\s+kører\s+(?:ad|via|over|gennem)\s+((?:(?!\n\n|;|(?<!\d)\.).){3,150})/gis,
    /omk[øoae]rs[aei1l]\s+ad\s*:\s*([^\n.;]+)/gi,
  ];
  for (const detourRe of detourPatterns) {
    for (const dm of filtered.matchAll(detourRe)) {
      for (const sm of dm[1].matchAll(STREET_WORD_RE)) {
        const st = normalizeStreetToken(sm[1]);
        if (!isLikelyNoiseStreet(st)) detourStreets.push(st);
      }
      for (const sm of dm[1].matchAll(MULTI_WORD_ROAD_RE)) {
        const st = normalizeStreetToken(sm[1]);
        if (!isLikelyNoiseStreet(st)) detourStreets.push(st);
      }
    }
  }
  const detourSet = new Set(detourStreets.map((s) => s.toLowerCase()));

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
    // Same-line only ([ \t]+) and reject dates (1.10, 5/10), scale ratios (1:25000), "#1", and distances (100 m, 2 km)
    const singleRe = new RegExp(
      `(${STREET_WORD_RE.source})[ \\t]+(?:nr\\.?[ \\t]*)?(?!#)(\\d{1,3}[A-Za-z]?)(?!\\d)(?!\\s*(?:\\.\\d|\\/\\d|:|km|m(?:\\b|\\d)|meter|%|kr))`,
      'i'
    );
    const ms = filtered.match(singleRe);
    if (ms && !isLikelyNoiseStreet(ms[1])) {
      singleHouseNumber = {
        street: normalizeStreetToken(ms[1]),
        number: ms[3].toUpperCase(),
      };
    }
  }
  // Fallback for Danish streets without standard road suffixes (e.g. "på Høje Støvring ud for nr. 3", "af Nordens Alle ved nr. 65")
  if (!houseNumberRange && !singleHouseNumber) {
    const explicitNrRe =
      /(?:^|[^\wÆØÅæøå])(?:på|ved|i|af|langs)\s+([A-ZÆØÅ][a-zæøåéüö]+(?:[ \t]+[A-ZÆØÅ][a-zæøåéüö]+){0,2})[ \t]+(?:ud[ \t]+for[ \t]+|ved[ \t]+|over[ \t]+for[ \t]+)?nr\.?[ \t]*(\d{1,3}[A-Za-z]?)(?!\d)(?![./]\d)/g;
    const stopPlace =
      /^(?:etape|del|bilag|rute|linje|skilt|stop|plan|kort|side|uge|vej|gade|punkt|område|strækning|kryds|nummer|nr|fase|zone|post|bom|tavle)$/i;
    for (const em of filtered.matchAll(explicitNrRe)) {
      const candSt = normalizeStreetToken(em[1]);
      const words = candSt.split(/\s+/);
      if (candSt.length >= 4 && !words.some((w) => stopPlace.test(w)) && !isLikelyNoiseStreet(candSt)) {
        singleHouseNumber = { street: candSt, number: em[2].toUpperCase() };
        break;
      }
    }
  }

  let betweenStreets = null;
  const betweenRe = new RegExp(
    `(?:mellem|fra)\\s+(?:krydset\\s+(?:ved\\s+)?)?(?:ved\\s+)?(${STREET_WORD_RE.source})\\s+(?:og|til)\\s+(?:krydset\\s+(?:ved\\s+)?)?(?:ved\\s+)?(${STREET_WORD_RE.source})`,
    'i'
  );
  const mb = filtered.match(betweenRe);
  if (mb && !isLikelyNoiseStreet(mb[1]) && !isLikelyNoiseStreet(mb[3])) {
    const fromStreet = normalizeStreetToken(mb[1]);
    const toStreet = normalizeStreetToken(mb[3]);
    const beforeClause = filtered.slice(0, mb.index);
    const beforeStreets = [...beforeClause.matchAll(STREET_WORD_RE)]
      .map((x) => normalizeStreetToken(x[1]))
      .filter((s) => !isLikelyNoiseStreet(s) && s.toLowerCase() !== fromStreet.toLowerCase() && s.toLowerCase() !== toStreet.toLowerCase());
    const mainStreet = beforeStreets.length ? beforeStreets[beforeStreets.length - 1] : fnHints.streets[0] || '';
    betweenStreets = { mainStreet, fromStreet, toStreet };
  }

  const junctions = [];
  const juncRe = new RegExp(
    `(${STREET_WORD_RE.source})\\s*(?:\\/|&|\\bog\\b|-)\\s*(${STREET_WORD_RE.source})`,
    'gi'
  );
  for (const jm of filtered.matchAll(juncRe)) {
    const rawA = String(jm[1] || '').trim();
    const rawB = String(jm[3] || '').trim();
    // Skip lowercase-initial OCR fragments (e.g. "esvej / psbæknoltvej")
    if (!/^[A-ZÆØÅ]/.test(rawA) || !/^[A-ZÆØÅ]/.test(rawB)) continue;
    const a = normalizeStreetToken(rawA);
    const b = normalizeStreetToken(rawB);
    if (isLikelyNoiseStreet(a) || isLikelyNoiseStreet(b)) continue;
    if (a.toLowerCase() === b.toLowerCase()) continue;
    // Never treat two detour-only roads (or a pair right after "omkørsel..." / "omlægning...") as the closed junction!
    if (detourSet.has(a.toLowerCase()) && detourSet.has(b.toLowerCase())) continue;
    const beforeJunc = filtered.slice(Math.max(0, (jm.index || 0) - 85), jm.index || 0);
    if (/(?:omk[øoae]rs|omlæg)/i.test(beforeJunc)) continue;
    if (
      betweenStreets &&
      ((betweenStreets.fromStreet.toLowerCase() === a.toLowerCase() && betweenStreets.toStreet.toLowerCase() === b.toLowerCase()) ||
        (betweenStreets.fromStreet.toLowerCase() === b.toLowerCase() && betweenStreets.toStreet.toLowerCase() === a.toLowerCase()))
    ) {
      continue;
    }
    junctions.push([a, b]);
  }

  // Also catch rotated CAD junction text like "Lyngbro Vildsundvej/ Krydsetved" where slash sits right after one road
  const cadSlashRe = new RegExp(
    `(${STREET_WORD_RE.source})\\s+(${STREET_WORD_RE.source})\\s*\\/|\\b(${STREET_WORD_RE.source})\\s*\\/\\s*(${STREET_WORD_RE.source})`,
    'gi'
  );
  for (const cm of filtered.matchAll(cadSlashRe)) {
    const rawA = String(cm[1] || cm[5] || '').trim();
    const rawB = String(cm[3] || cm[7] || '').trim();
    if (!/^[A-ZÆØÅ]/.test(rawA) || !/^[A-ZÆØÅ]/.test(rawB)) continue;
    const a = normalizeStreetToken(rawA);
    const b = normalizeStreetToken(rawB);
    if (!a || !b || isLikelyNoiseStreet(a) || isLikelyNoiseStreet(b)) continue;
    if (a.toLowerCase() === b.toLowerCase()) continue;
    if (!junctions.some(([x, y]) => (x.toLowerCase() === a.toLowerCase() && y.toLowerCase() === b.toLowerCase()) || (x.toLowerCase() === b.toLowerCase() && y.toLowerCase() === a.toLowerCase()))) {
      junctions.unshift([a, b]);
    }
  }

  const knownCitySet = new Set(DANISH_WEAK_SUFFIX_TOWNS);
  for (const p of postcodes) {
    if (p.city) knownCitySet.add(p.city.toLowerCase());
  }
  if (municipality) {
    const mRoot = municipality.replace(/\s+kommune$/i, '').trim().toLowerCase();
    if (mRoot.length >= 4) knownCitySet.add(mRoot);
  }

  const counts = new Map();
  const addStreet = (name, weight = 1) => {
    const rawStr = String(name || '').trim();
    // Skip lowercase-initial OCR fragments clipped on the left (e.g. "ørregade", "ndvej", "gselgardvej")
    if (rawStr && /^[a-zæøå]/.test(rawStr)) return;
    // For two-word directional matches (e.g. "Ny vej åbner" vs "Ny Vej" / "Sønder Alle"), require Capitalized 2nd word
    if (/\s/.test(rawStr)) {
      const parts = rawStr.split(/\s+/);
      const lastPart = parts[parts.length - 1] || '';
      if (/^[a-zæøå]/.test(lastPart)) return;
    }
    const norm = normalizeStreetToken(rawStr);
    if (isLikelyNoiseStreet(norm)) return;
    const key = norm.toLowerCase();
    const effWeight = knownCitySet.has(key) && !STRICT_ROAD_SUFFIX_RE.test(norm) ? weight * 0.05 : weight;
    const prev = counts.get(key) || { name: norm, score: 0 };
    prev.score += effWeight;
    counts.set(key, prev);
  };

  if (houseNumberRange?.street) addStreet(houseNumberRange.street, 8);
  if (singleHouseNumber?.street) addStreet(singleHouseNumber.street, 4);
  if (betweenStreets?.mainStreet) addStreet(betweenStreets.mainStreet, 8);
  for (const s of fnHints.streets) addStreet(s, 9);

  const labeledStreets = [];
  const labelRe =
    /(?<![A-Za-zÆØÅæøå])(?:spærret\s+vej|adresse|vejnavn|vej\s*:|strækning|sted\s*:|projekt\s*:|emne\s*:|omkørsel\s*[-–:])[ \t]*([^\n]+)/gi;
  for (const lm of filtered.matchAll(labelRe)) {
    for (const sm of lm[1].matchAll(STREET_WORD_RE)) {
      const rawTok = String(sm[1] || '').trim();
      if (!/^[A-ZÆØÅ]/.test(rawTok)) continue;
      const st = normalizeStreetToken(rawTok);
      if (!isLikelyNoiseStreet(st)) {
        addStreet(st, 5);
        labeledStreets.push(st);
      }
    }
    for (const sm of lm[1].matchAll(MULTI_WORD_ROAD_RE)) {
      const st = normalizeStreetToken(sm[1]);
      if (!isLikelyNoiseStreet(st)) {
        addStreet(st, 5);
        labeledStreets.push(st);
      }
    }
  }

  for (const sm of filtered.matchAll(STREET_WORD_RE)) {
    const rawTok = String(sm[1] || '').trim();
    // Skip ordinary lowercase prose words (only accept Capitalized or ALL-CAPS road names)
    if (!/^[A-ZÆØÅ]/.test(rawTok)) continue;
    const st = normalizeStreetToken(rawTok);
    if (!isLikelyNoiseStreet(st)) {
      addStreet(st, detourSet.has(st.toLowerCase()) ? 0.5 : 2);
    }
  }
  for (const sm of filtered.matchAll(MULTI_WORD_ROAD_RE)) {
    const st = normalizeStreetToken(sm[1]);
    if (!isLikelyNoiseStreet(st)) {
      addStreet(st, detourSet.has(st.toLowerCase()) ? 0.5 : 2);
    }
  }

  // Boost street names paired with a 4-digit municipal road code in title blocks (e.g. "4910 LYNGBRO")
  const roadCodeRe = /\b[1-9]\d{3}[ \t]+([A-ZÆØÅ][A-Za-zÆØÅæøå\-]{3,28})\b/g;
  for (const rcm of filtered.matchAll(roadCodeRe)) {
    const w = rcm[1];
    if (STRICT_ROAD_SUFFIX_RE.test(w)) {
      addStreet(w, 7);
    }
  }

  // Extract explicit town/village hints paired with a street name:
  // A) "Vejnavn: Vebbestrup, Ndr Truevej"  B) "Skindbjergvej, Gammel Skørping" / "Blåsigvej Øst, Hjørring"
  let textCityHint = '';
  const cityStopRe =
    /^(?:danmark|kommune|region|dato|målforhold|målestok|etape|del|bilag|uge|kl|nr|fra|til|og|eller|men|som|der|ved|på|i|med|for|af|uden|efter|før|mens|spærret|spærring|omkørsel|arbejdsområde|gennemkørsel|beboerkørsel|bussen|busserne|rute|skilteplan|afmærkning|tidspunkt|udskrevet|indeholder)$/i;
  const isValidCityHint = (cand) => {
    const c = normalizeStreetToken(cand);
    if (c.length < 3 || /\d/.test(c)) return false;
    const parts = c.split(/\s+/);
    if (parts.length > 2) return false;
    if (parts.some((w) => cityStopRe.test(w) || STRICT_ROAD_SUFFIX_RE.test(w))) return false;
    return true;
  };
  const mTownBeforeStreet = filtered.match(
    new RegExp(
      `(?:vejnavn|adresse|sted|lokation)\\s*:\\s*([A-ZÆØÅ][a-zæøåéüö]{2,20}(?:[ \\t]+[A-ZÆØÅ][a-zæøåéüö]{2,20})?)[ \\t]*,[ \\t]*(?:${STREET_WORD_RE.source})`,
      'i'
    )
  );
  if (mTownBeforeStreet && /^[A-ZÆØÅ]/.test(mTownBeforeStreet[1]) && isValidCityHint(mTownBeforeStreet[1])) {
    textCityHint = normalizeStreetToken(mTownBeforeStreet[1]);
  }
  if (!textCityHint) {
    const streetCommaTownRe = new RegExp(
      `(${STREET_WORD_RE.source})(?:[ \\t]+(?:Nord|Syd|Øst|Vest))?[ \\t]*,[ \\t]*([A-ZÆØÅ][a-zæøåéüö]{2,20}(?:[ \\t]+[A-ZÆØÅ][a-zæøåéüö]{2,20})?)(?=[ \\t]*(?:\\n|$|[.,;(]|Tidspunkt|Udskrevet|Mål|Dato|Indeholder))`,
      'g'
    );
    for (const cm of filtered.matchAll(streetCommaTownRe)) {
      if (!isLikelyNoiseStreet(cm[1]) && isValidCityHint(cm[3])) {
        textCityHint = normalizeStreetToken(cm[3]);
        break;
      }
    }
  }

  // Extract explicit unserved bus-stop place name (e.g. "betjener ikke følgende stoppesteder: Barsbøl.")
  let unservedStop = '';
  const mUnserved = filtered.match(
    /(?:betjener|anløber|stopper)\s+ikke\s+(?:ved\s+)?(?:følgende\s+)?(?:stoppesteder?|holdepladser?)\s*:\s*\n?[ \t]*([A-ZÆØÅ][A-Za-zÆØÅæøåéüö\-]+(?:[ \t]+[A-ZÆØÅ][a-zæøåéüö]+)?)(?=[.,;\n]|$)/i
  );
  if (mUnserved) {
    const cand = normalizeStreetToken(mUnserved[1]);
    if (cand.length >= 3 && !STRICT_ROAD_SUFFIX_RE.test(cand) && !isLikelyNoiseStreet(cand)) {
      unservedStop = cand;
    }
  }

  // Extract explicit town-to-town detour header (e.g. "Omkørsel: Oue Vive", "Omkørsel Valsgaard-Hobro")
  let betweenPlaces = null;
  const placeRangeStopRe =
    /^(?:mellem|via|ad|over|gennem|fra|til|og|for|ved|kl|rute|bussen|busserne|etape|del|bilag|uge|plan|kort|dato|mulighed|skilt|skilte|ruter|busruter|høje|store|lille|nørre|sønder|øster|vester|gammel|gamle|ny|nye|gl|ndr|sdr|nedre|øvre|skarp|midlertidig|spærring|afspærring|arbejde|vejarbejde)$/i;
  const mBetweenPlaces = filtered.match(
    /(?:^|\n)[ \t]*omkørsel[ \t]*[:\-–]?[ \t]+([A-ZÆØÅ][a-zæøåéüö]{2,20})(?:[ \t]*[-–—][ \t]*|[ \t]+(?:til|og)[ \t]+|[ \t]+)([A-ZÆØÅ][a-zæøåéüö]{2,20})(?=[ \t]*(?:\d|\n|$|[,.;(]))/i
  );
  if (mBetweenPlaces && /^[A-ZÆØÅ]/.test(mBetweenPlaces[1]) && /^[A-ZÆØÅ]/.test(mBetweenPlaces[2])) {
    const pA = normalizeStreetToken(mBetweenPlaces[1]);
    const pB = normalizeStreetToken(mBetweenPlaces[2]);
    if (
      pA.toLowerCase() !== pB.toLowerCase() &&
      !placeRangeStopRe.test(pA) &&
      !placeRangeStopRe.test(pB) &&
      !STRICT_ROAD_SUFFIX_RE.test(pA) &&
      !STRICT_ROAD_SUFFIX_RE.test(pB)
    ) {
      betweenPlaces = [pA, pB];
    }
  }

  const streetCandidates = [...counts.values()]
    .sort((a, b) => b.score - a.score)
    .map((x) => x.name);

  const dates = [...new Set((original.match(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g) || []).slice(0, 6))];

  const nonDetourCandidate = streetCandidates.find((s) => !detourSet.has(s.toLowerCase())) || '';
  const primaryStreet =
    houseNumberRange?.street ||
    betweenStreets?.mainStreet ||
    fnHints.streets[0] ||
    singleHouseNumber?.street ||
    nonDetourCandidate ||
    (betweenPlaces || unservedStop ? '' : streetCandidates[0] || '');

  return {
    primaryStreet,
    streetCandidates: streetCandidates.slice(0, 12),
    labeledStreets: [...new Set(labeledStreets)],
    postcodes,
    postcode: postcodes[0]?.postcode || '',
    city: postcodes[0]?.city || fnCityHint || textCityHint || '',
    municipality,
    houseNumberRange,
    singleHouseNumber,
    betweenStreets,
    betweenPlaces,
    unservedStop,
    junctions: junctions.slice(0, 6),
    detourStreets: [...new Set(detourStreets)],
    distanceMeters,
    mapScale,
    coords,
    dates,
    fileNameHints: fnHints,
    rawText: original,
  };
}

// On unlabelled map scans (no filename street, no house-number/junction/coords), promote any recognized street label
// sitting directly adjacent to the CV-detected red closure line (dist <= 0.16 on page) over peripheral highways!
export function boostStreetsNearCvClosure(parsed, mapLabels = [], cvFeats = null) {
  if (!parsed || !Array.isArray(mapLabels) || !mapLabels.length || !cvFeats) return parsed;
  if (
    parsed.fileNameHints?.streets?.length ||
    parsed.houseNumberRange ||
    parsed.singleHouseNumber ||
    parsed.betweenStreets ||
    parsed.junctions?.length ||
    parsed.coords
  ) {
    return parsed;
  }
  const inFrame = (nx, ny) => nx >= 0.05 && nx <= 0.88 && ny >= 0.08 && ny <= 0.89 && !(nx > 0.79 && ny > 0.48);
  const segs = [...(cvFeats.redVectors || []), ...(cvFeats.redSegments || [])].filter((s) => {
    const pts = Array.isArray(s?.points) ? s.points : [];
    if (pts.length < 2) return false;
    const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
    const cy = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    return inFrame(cx, cy);
  });
  if (!segs.length) return parsed;
  const targetPts = segs[0].points;

  const candSet = new Set((parsed.streetCandidates || []).map((s) => s.toLowerCase()));
  const near = [];
  for (const lb of mapLabels) {
    const txt = normalizeStreetToken(lb?.text || '');
    if (!txt || !candSet.has(txt.toLowerCase()) || !STRICT_ROAD_SUFFIX_RE.test(txt)) continue;
    let bestD = Infinity;
    for (const [px, py] of targetPts) {
      const d = Math.hypot(lb.nx - px, lb.ny - py);
      if (d < bestD) bestD = d;
    }
    if (bestD <= 0.16) {
      near.push({ name: txt, dist: bestD });
    }
  }
  if (!near.length) return parsed;
  near.sort((a, b) => a.dist - b.dist);
  const promoted = near[0].name;
  const reordered = [
    promoted,
    ...(parsed.streetCandidates || []).filter((s) => s.toLowerCase() !== promoted.toLowerCase()),
  ];
  return {
    ...parsed,
    primaryStreet: promoted,
    streetCandidates: reordered,
  };
}

// --- Open, free, token-free geocoding: Photon (Komoot/OSM) + Nominatim (OSM) with caching & gentle throttling ---

const geoCache = new Map();
let externalGeoCacheHooks = null;

export function setGeoCacheHooks(hooks) {
  externalGeoCacheHooks = hooks || null;
}

const IS_NODE_ENV = typeof process !== 'undefined' && Boolean(process.versions?.node);
let lastNomRequestAt = 0;
let photonFailStreak = 0;
let photonDisabledUntil = 0;
let nomRejectStreak = 0;
let nomAbortedForSession = false;

export function getGeocodeHealth() {
  return { nomAbortedForSession, nomRejectStreak, photonDisabled: Date.now() < photonDisabledUntil };
}

async function fetchJsonSafe(url, timeoutMs = 6500, headers = null) {
  const cacheKey = String(url);
  if (geoCache.has(cacheKey)) return geoCache.get(cacheKey);
  if (externalGeoCacheHooks?.get) {
    const ext = externalGeoCacheHooks.get(cacheKey);
    if (ext !== undefined) {
      geoCache.set(cacheKey, ext);
      return ext;
    }
  }

  const isPhoton = url.startsWith(PHOTON_BASE);
  if (isPhoton && Date.now() < photonDisabledUntil) return null;

  const isNominatim = url.startsWith(NOMINATIM_BASE);
  if (isNominatim && nomAbortedForSession) return null;
  if (isNominatim) {
    const wait = Math.max(0, 1100 - (Date.now() - lastNomRequestAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNomRequestAt = Date.now();
  }

  const reqHeaders = { ...(headers || {}) };
  if (IS_NODE_ENV && !reqHeaders['User-Agent']) {
    reqHeaders['User-Agent'] = 'vejarb-klassisk/1.0 (local-selftest)';
  }

  const effectiveTimeout = isPhoton ? Math.min(timeoutMs, 2600) : timeoutMs;
  const maxAttempts = isPhoton ? 1 : 2;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), effectiveTimeout);
    try {
      const resp = await fetch(url, { signal: ctrl.signal, headers: Object.keys(reqHeaders).length ? reqHeaders : undefined });
      clearTimeout(timer);
      if (resp.ok) {
        if (isPhoton) photonFailStreak = 0;
        if (isNominatim) nomRejectStreak = 0;
        const json = await resp.json();
        geoCache.set(cacheKey, json);
        if (externalGeoCacheHooks?.set) externalGeoCacheHooks.set(cacheKey, json);
        return json;
      }
      if (isPhoton) {
        photonFailStreak++;
        if (photonFailStreak >= 2) photonDisabledUntil = Date.now() + 180_000;
        return null;
      }
      if (isNominatim && (resp.status === 403 || resp.status === 429)) {
        nomRejectStreak++;
        if (nomRejectStreak >= 3) {
          nomAbortedForSession = true;
          return null;
        }
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (resp.status === 429 || resp.status >= 500) {
        await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
        continue;
      }
      return null;
    } catch {
      clearTimeout(timer);
      if (isPhoton) {
        photonFailStreak++;
        if (photonFailStreak >= 2) photonDisabledUntil = Date.now() + 180_000;
        return null;
      }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

function distMetersSimple(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function normalizePhotonFeature(feat) {
  const coords = feat?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lon = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < 54.4 || lat > 58.0 || lon < 7.8 || lon > 15.5) return null;
  const p = feat.properties || {};
  if (p.countrycode && String(p.countrycode).toUpperCase() !== 'DK') return null;
  const name = p.name || p.street || '';
  const houseNo = p.housenumber || '';
  const postcode = String(p.postcode || '').trim();
  const city = p.city || p.town || p.village || p.locality || p.county || '';
  const labelParts = [
    [p.street || name, houseNo].filter(Boolean).join(' ').trim(),
    [postcode, city].filter(Boolean).join(' ').trim(),
  ].filter(Boolean);
  return {
    lat: Number(lat.toFixed(6)),
    lon: Number(lon.toFixed(6)),
    name: p.street || name,
    houseNo,
    postcode,
    city,
    locality: p.locality || '',
    type: p.type || '',
    label: labelParts.join(', ') || name,
  };
}

export async function photonSearchDk(query, limit = 8, { regionId = 'dk' } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const reg = SEARCH_REGIONS[regionId];
  const bbox = reg ? reg.bbox.join(',') : DK_BBOX;
  const url = `${PHOTON_BASE}?q=${encodeURIComponent(q)}&limit=${limit}&bbox=${bbox}`;
  const data = await fetchJsonSafe(url);
  if (!Array.isArray(data?.features)) return [];
  return data.features.map(normalizePhotonFeature).filter(Boolean);
}

export async function nominatimSearchDk(query, limit = 5, { regionId = 'dk', bounded = false } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const params = new URLSearchParams({
    format: 'jsonv2',
    countrycodes: 'dk',
    addressdetails: '1',
    limit: String(limit),
    q,
  });
  const reg = SEARCH_REGIONS[regionId];
  if (reg && reg.id !== 'dk') {
    const [minLon, minLat, maxLon, maxLat] = reg.bbox;
    // Nominatim viewbox format is left,top,right,bottom (minLon,maxLat,maxLon,minLat)
    params.set('viewbox', `${minLon},${maxLat},${maxLon},${minLat}`);
    if (bounded) params.set('bounded', '1');
  }
  const data = await fetchJsonSafe(`${NOMINATIM_BASE}?${params.toString()}`);
  if (!Array.isArray(data)) return [];
  return data
    .map((it) => {
      const lat = Number(it.lat);
      const lon = Number(it.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const addr = it.address || {};
      const postcode = String(addr.postcode || '').trim();
      const city = addr.city || addr.town || addr.village || addr.municipality || '';
      const name = addr.road || it.name || String(it.display_name || '').split(',')[0].trim();
      return {
        lat: Number(lat.toFixed(6)),
        lon: Number(lon.toFixed(6)),
        name,
        houseNo: addr.house_number || '',
        postcode,
        city,
        locality: addr.suburb || addr.hamlet || '',
        type: it.type || '',
        label: it.display_name || [name, postcode, city].filter(Boolean).join(', '),
      };
    })
    .filter(Boolean);
}

// Fast live autocomplete for search box (Photon first, Nominatim fallback — 0 tokens, 0 401s)
export async function searchDanishAutocomplete(query, limit = 7, { regionId = 'dk' } = {}) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  let hits = await photonSearchDk(q, limit, { regionId });
  if (!hits.length) hits = await nominatimSearchDk(q, limit, { regionId });
  // Deduplicate by label
  const seen = new Set();
  return hits.filter((h) => {
    const k = `${h.label}|${h.lat.toFixed(3)}|${h.lon.toFixed(3)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// Generate Danish spelling variants (ASCII aa/ae/oe -> å/æ/ø, and silent-d ld/nd -> l/n such as Vildsundvej -> Vilsundvej)
function danishAsciiSpellingVariant(s) {
  const alt = String(s || '')
    .replace(/aa/g, 'å')
    .replace(/Aa/g, 'Å')
    .replace(/ae/g, 'æ')
    .replace(/Ae/g, 'Æ')
    .replace(/oe/g, 'ø')
    .replace(/Oe/g, 'Ø');
  return alt !== s ? alt : '';
}

function danishSpellingVariants(s) {
  const orig = String(s || '').trim();
  if (!orig) return [];
  const out = [];
  const add = (v) => {
    if (v && v.toLowerCase() !== orig.toLowerCase() && !out.some((x) => x.toLowerCase() === v.toLowerCase())) {
      out.push(v);
    }
  };
  add(danishAsciiSpellingVariant(orig));
  // Silent-d variations common in Danish road/place names (e.g. Vildsundvej <-> Vilsundvej, Guldager <-> Gulager)
  if (/ld[bcdfghjklmnpqrstvwxz]/i.test(orig)) add(orig.replace(/ld([bcdfghjklmnpqrstvwxz])/gi, 'l$1'));
  if (/nd[bcdfghjklmnpqrstvwxz]/i.test(orig)) add(orig.replace(/nd([bcdfghjklmnpqrstvwxz])/gi, 'n$1'));
  // Accent variation for Danish "Allé" / "Alle" (e.g. "Sønder Alle" <-> "Sønder Allé")
  if (/(?:^|\s|[a-zæøå])all[eé](?:en)?$/i.test(orig)) {
    if (/allé(en)?$/i.test(orig)) add(orig.replace(/allé(en)?$/i, 'alle$1'));
    else add(orig.replace(/alle(en)?$/i, 'allé$1'));
  }
  // Common Danish street-name abbreviations & directional adjective inflections (with or without dot)
  if (/^Dr\.?\s+/i.test(orig)) add(orig.replace(/^Dr\.?\s+/i, 'Dronning '));
  if (/^Gl\.?\s+/i.test(orig)) add(orig.replace(/^Gl\.?\s+/i, 'Gammel '));
  if (/^Gammel\s+/i.test(orig)) add(orig.replace(/^Gammel\s+/i, 'Gl. '));
  if (/^S[ck]t\.?\s+/i.test(orig)) add(orig.replace(/^S[ck]t\.?\s+/i, 'Sankt '));
  if (/^Sdr\.?\s+/i.test(orig)) {
    add(orig.replace(/^Sdr\.?\s+/i, 'Søndre '));
    add(orig.replace(/^Sdr\.?\s+/i, 'Sønder '));
  }
  if (/^Ndr\.?\s+/i.test(orig)) {
    add(orig.replace(/^Ndr\.?\s+/i, 'Nordre '));
    add(orig.replace(/^Ndr\.?\s+/i, 'Nørre '));
  }
  if (/^Sønder\s+/i.test(orig)) add(orig.replace(/^Sønder\s+/i, 'Søndre '));
  if (/^Søndre\s+/i.test(orig)) add(orig.replace(/^Søndre\s+/i, 'Sønder '));
  if (/^Nørre\s+/i.test(orig)) add(orig.replace(/^Nørre\s+/i, 'Nordre '));
  if (/^Nordre\s+/i.test(orig)) add(orig.replace(/^Nordre\s+/i, 'Nørre '));
  if (/^Øster\s+/i.test(orig)) add(orig.replace(/^Øster\s+/i, 'Østre '));
  if (/^Østre\s+/i.test(orig)) add(orig.replace(/^Østre\s+/i, 'Øster '));
  if (/^Vester\s+/i.test(orig)) add(orig.replace(/^Vester\s+/i, 'Vestre '));
  if (/^Vestre\s+/i.test(orig)) add(orig.replace(/^Vestre\s+/i, 'Vester '));
  return out;
}

function filterByPostcode(hits, postcode) {
  const pc = String(postcode || '').trim();
  if (!pc || !hits.length) return hits;
  const exact = hits.filter((h) => h.postcode === pc);
  if (exact.length) return exact;
  // Reject hits from a completely different postal region (different first digit)
  const sameRegion = hits.filter((h) => !h.postcode || h.postcode[0] === pc[0]);
  return sameRegion.length ? sameRegion : hits;
}

function normalizeStreetCompare(s) {
  return normalizeStreetToken(s)
    .toLowerCase()
    .replace(/allé/g, 'alle')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function lookupHouseAddress(streetName, houseNo, { postcode = '', city = '', regionId = 'dk', requireExactHouse = false } = {}) {
  const st = normalizeStreetToken(streetName);
  const nr = String(houseNo || '').trim().toUpperCase();
  if (!st || !nr) return null;
  const effRegion = postcode || city ? 'dk' : regionId;
  const variants = [st, ...danishSpellingVariants(st)];
  const allowedNorms = new Set(variants.map(normalizeStreetCompare));
  const matchesStreet = (h) => {
    const hn = normalizeStreetCompare(h?.name || '');
    return Boolean(hn && allowedNorms.has(hn));
  };
  let fallbackHit = null;
  for (const candSt of variants) {
    const q = [candSt, nr, postcode, city].filter(Boolean).join(' ');
    let hits = filterByPostcode(await photonSearchDk(q, 8, { regionId: effRegion }), postcode).filter(matchesStreet);
    let exact = hits.find((h) => h.houseNo.toUpperCase() === nr);
    if (!exact) {
      const nomHits = filterByPostcode(
        await nominatimSearchDk(q, 8, { regionId: effRegion, bounded: effRegion !== 'dk' }),
        postcode
      ).filter(matchesStreet);
      exact = nomHits.find((h) => h.houseNo.toUpperCase() === nr);
      if (!hits.length) hits = nomHits;
    }
    // If village/city name differed from OSM postal town (e.g. village "Vebbestrup" vs postal town "9500 Hobro"),
    // retry exact house number without city inside regionId!
    if (!exact && city && !postcode) {
      const qNoCity = `${candSt} ${nr}`;
      const rHits = (await photonSearchDk(qNoCity, 8, { regionId })).filter(matchesStreet);
      exact = rHits.find((h) => h.houseNo.toUpperCase() === nr);
      if (!exact) {
        const nHits = (await nominatimSearchDk(qNoCity, 8, { regionId, bounded: regionId !== 'dk' })).filter(matchesStreet);
        exact = nHits.find((h) => h.houseNo.toUpperCase() === nr);
      }
    }
    if (exact) return exact;
    if (!fallbackHit && hits[0]) fallbackHit = hits[0];
  }
  return requireExactHouse ? null : fallbackHit;
}

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

// Extract clean Capitalized Danish village/town candidates from OCR/PDF map text (for rural road disambiguation)
export function extractMapPlaceCandidates(rawText, excludeStreet = '') {
  const s = String(rawText || '');
  if (!s) return [];
  const exLow = String(excludeStreet || '').toLowerCase();
  const stopRe =
    /^(?:papirformat|skilteplan|afmærkning|afmærkningsplan|omkørsel|omkørselsplan|spærring|spærret|arbejdsområde|arbejdskørsel|gennemkørsel|entreprenør|signaturer|kommune|region|danmark|geodatastyrelsen|geodanmark|dataforsyningen|standardkort|projekter|skilte|rediger|kontakt|hjælp|tilladelse|bilag|etape|tegning|oversigt|trafikudmelding|ansvarlig|forventet|kilometrering|tilrettelægges|arbejdet|adgang|aftalt|skolen|betonklods|trafikværn|autoværn|tavlestander|signalstander|spolearbejde|asfaltarbejde|fjernvarme|vejnavn|adresse|strækning|lokation|koordinat)$/i;
  const seen = new Set();
  const out = [];
  // Prefer 2-word Danish village names first (e.g. "Skarp Salling", "Vester Hornum", "Øster Jølby")
  const twoWordRe = /(?<![A-Za-zÆØÅæøå])((?:Vester|Øster|Nørre|Sønder|Store|Lille|Skarp|Gammel|Ny|Over|Neder)\s+[A-ZÆØÅ][a-zæøå]{3,16})(?![A-Za-zÆØÅæøå])/g;
  for (const m of s.matchAll(twoWordRe)) {
    const w = m[1].trim();
    const k = w.toLowerCase();
    if (k === exLow || STRICT_ROAD_SUFFIX_RE.test(w) || seen.has(k)) continue;
    seen.add(k);
    out.push(w);
  }
  const singleRe = /(?<![A-Za-zÆØÅæøå])([A-ZÆØÅ][a-zæøå]{5,18})(?![A-Za-zÆØÅæøå])/g;
  for (const m of s.matchAll(singleRe)) {
    const w = m[1].trim();
    const k = w.toLowerCase();
    if (k === exLow || STRICT_ROAD_SUFFIX_RE.test(w) || stopRe.test(w) || isLikelyNoiseStreet(w) || seen.has(k)) continue;
    seen.add(k);
    out.push(w);
  }
  return out.slice(0, 4);
}

// Match a candidate's town/village/locality name against document/OCR text, tolerating map-border truncation
// (e.g. "Vester Hornum" clipped to "Vester Hornu") and 1-char OCR typos on longer place names.
export function matchPlaceNameInText(placeName, textLow, textWords = null) {
  const p = String(placeName || '')
    .replace(/\s+kommune$/i, '')
    .trim()
    .toLowerCase();
  if (p.length < 4 || /^\d+$/.test(p)) return 0;
  if (p === 'danmark' || p.startsWith('region ')) return 0;

  if (textLow.includes(p)) return 7;
  // Border-truncated prefix match (e.g. "Vester Hornum" -> "Vester Hornu" at edge of map)
  if (p.length >= 7) {
    const p1 = p.slice(0, p.length - 1);
    if (textLow.includes(p1)) return 6;
    if (p.length >= 10) {
      const p2 = p.slice(0, p.length - 2);
      if (textLow.includes(p2)) return 5;
    }
  }
  // 1-edit fuzzy OCR match on single place word >= 6 chars
  if (!p.includes(' ') && p.length >= 6 && Array.isArray(textWords)) {
    for (const w of textWords) {
      if (w.length >= 5 && Math.abs(w.length - p.length) <= 1 && levenshteinDistance(p, w) <= 1) {
        return 4;
      }
    }
  }
  return 0;
}

// Multi-street geographic triangulation: respects explicit postcode/municipality first;
// when neither is present, prefers matches inside preferredRegion (e.g. Nordjylland / NT) and surrounded by plan neighbors!
export async function lookupStreetDisambiguated(
  primaryStreet,
  otherStreets = [],
  { postcode = '', city = '', municipality = '', muniAnchor = null, postcodeAnchor = null, cityAnchor = null, regionId = 'dk', rawText = '' } = {}
) {
  const st = normalizeStreetToken(primaryStreet);
  if (!st) return null;
  // Only disable regional preference when we have a verified postcode/municipality anchor
  // (prevents unverified filename words like "Store" from pushing common street lookups outside the region!)
  const hasExplicitArea = Boolean(postcodeAnchor || muniAnchor || postcode || municipality);
  const effRegion = hasExplicitArea ? 'dk' : regionId;

  const queryFor = async (streetStr, overrideArea = '') => {
    const areaPart = overrideArea || [postcode, city || municipality].filter(Boolean).join(' ');
    const q = [streetStr, areaPart].filter(Boolean).join(' ');
    const sLow = streetStr.toLowerCase();
    const hasNameMatch = (arr) =>
      arr.some((h) => {
        const hn = String(h.name || '').toLowerCase();
        return hn === sLow || hn.includes(sLow) || sLow.includes(hn);
      });
    let hits = filterByPostcode(await photonSearchDk(q, 12, { regionId: effRegion }), postcode);
    // Do NOT accept Photon fallback hits on an unrelated road in the same town (e.g. "Vestergade" when searching "Manstrupvej")
    if (!hits.length || !hasNameMatch(hits)) {
      const nomHits = filterByPostcode(await nominatimSearchDk(q, 15, { regionId: effRegion, bounded: effRegion !== 'dk' }), postcode);
      if (nomHits.length && hasNameMatch(nomHits)) hits = nomHits;
      else if (!hits.length && nomHits.length) hits = nomHits;
    }
    // If query with unverified city failed, retry street alone inside regionId BEFORE falling back nationwide!
    if ((!hits.length || !hasNameMatch(hits)) && !overrideArea && city && !postcode && !municipality && regionId !== 'dk') {
      const regHits = await nominatimSearchDk(streetStr, 15, { regionId, bounded: true });
      if (regHits.length && hasNameMatch(regHits)) hits = regHits;
    }
    // If bounded regional search found nothing, try nationwide
    if ((!hits.length || !hasNameMatch(hits)) && effRegion !== 'dk' && !overrideArea) {
      const dkHits = await nominatimSearchDk(streetStr, 15, { regionId: 'dk', bounded: false });
      if (dkHits.length && hasNameMatch(dkHits)) hits = dkHits;
    }
    // If postcode/city query returned nothing, try street near postcodeAnchor or inside regionId
    if ((!hits.length || !hasNameMatch(hits)) && !overrideArea) {
      const broad = await nominatimSearchDk(streetStr, 15, { regionId, bounded: !postcode && regionId !== 'dk' });
      const filteredBroad = postcodeAnchor
        ? broad.filter((h) => distMetersSimple(h, postcodeAnchor) <= 18000)
        : filterByPostcode(broad, postcode);
      if (filteredBroad.length && hasNameMatch(filteredBroad)) hits = filteredBroad;
      else if (broad.length && hasNameMatch(broad)) hits = broad;
    }
    return hits;
  };

  let candidates = await queryFor(st);
  if (!candidates.length) {
    for (const alt of danishSpellingVariants(st)) {
      candidates = await queryFor(alt);
      if (candidates.length) break;
    }
  }
  if (!candidates.length) return null;

  const stLow = st.toLowerCase();
  const altLows = danishSpellingVariants(st).map((v) => v.toLowerCase());
  const filterExact = (arr) => {
    const exact = arr.filter((c) => {
      const cn = String(c.name || '').toLowerCase();
      return cn === stLow || altLows.includes(cn);
    });
    return exact.length ? exact : arr;
  };
  let pool = filterExact(candidates);

  const textLow = String(rawText || '').toLowerCase();
  const textWords = [...new Set(textLow.match(/[a-zæøå]{5,}/g) || [])];
  // Prioritize multi-word & longer street names as disambiguating neighbors (far more unique across Denmark than "Søvej"/"Østergade")
  const neighbors = (otherStreets || [])
    .filter((s) => s && s.toLowerCase() !== stLow)
    .sort((a, b) => {
      const aMulti = a.includes(' ') ? 1 : 0;
      const bMulti = b.includes(' ') ? 1 : 0;
      if (bMulti !== aMulti) return bMulti - aMulti;
      return b.length - a.length;
    })
    .slice(0, 5);
  const neighborHitsByName = new Map();
  const neighborHits = [];
  for (const ns of neighbors) {
    const nsVariants = [ns, ...danishSpellingVariants(ns)];
    let bestH = [];
    for (const nv of nsVariants) {
      const nq = [nv, postcode || municipality].filter(Boolean).join(' ');
      const nvLow = nv.toLowerCase();
      let h = await photonSearchDk(nq, 8, { regionId: effRegion });
      const okName = (arr) => arr.some((x) => String(x.name || '').toLowerCase() === nvLow);
      if (!h.length || !okName(h)) {
        const nh = await nominatimSearchDk(nq, 10, { regionId: effRegion, bounded: effRegion !== 'dk' });
        if (nh.length) h = nh;
      }
      const cleanH = h.filter((x) => String(x.name || '').toLowerCase() === nvLow);
      if (cleanH.length) {
        bestH = cleanH;
        break;
      }
      if (!bestH.length && h.length) bestH = h;
    }
    if (bestH.length) {
      neighborHitsByName.set(ns.toLowerCase(), bestH);
      neighborHits.push(...bestH);
    }
  }

  // Rarity-inverted co-occurrence: if a very common primary street (e.g. Nørregade/Søndergade/Vestergade)
  // did not overlap with the RAREST neighbor street in its top-15 results (even if it overlapped a common neighbor like Søvej),
  // anchor on the rarest neighbor(s) and re-query primaryStreet in those towns!
  const rareGroups = [...neighborHitsByName.values()].sort((a, b) => a.length - b.length);
  const rarestMatchedInPool =
    rareGroups.length > 0 &&
    pool.some((cand) => rareGroups[0].some((nh) => distMetersSimple(cand, nh) <= 3500));
  if (!rarestMatchedInPool && rareGroups.length > 0 && !postcode) {
    const probedAreas = new Set();
    const extraHits = [];
    for (const grp of rareGroups.slice(0, 2)) {
      for (const nh of grp.slice(0, 3)) {
        const area = [nh.postcode, nh.city].filter(Boolean).join(' ').trim();
        if (!area || probedAreas.has(area.toLowerCase())) continue;
        probedAreas.add(area.toLowerCase());
        const localHits = await queryFor(st, area);
        for (const lh of localHits) {
          if (distMetersSimple(lh, nh) <= 3500) extraHits.push(lh);
        }
        if (probedAreas.size >= 4) break;
      }
      if (extraHits.length) break;
    }
    if (extraHits.length) {
      pool = filterExact([...pool, ...extraHits]);
    }
  }

  // Rural map village-anchor disambiguation: when a road exists in multiple municipalities and had no matching
  // neighbor streets or postcode/municipality anchor, look up clean Capitalized village/town words from map OCR
  // (e.g. "Hemdrup", "Skarp Salling") and score/probe candidates within <= 6 km of those villages!
  const placeAnchors = [];
  if (pool.length >= 2 && !postcodeAnchor && !muniAnchor && neighborHits.length === 0 && rawText) {
    const placeWords = extractMapPlaceCandidates(rawText, st);
    for (const pw of placeWords.slice(0, 3)) {
      const pHits = await nominatimSearchDk(pw, 4, { regionId: effRegion, bounded: effRegion !== 'dk' });
      const settlements = pHits.filter((h) => /village|hamlet|town|suburb|city|locality|administrative/i.test(h.type));
      placeAnchors.push(...settlements.slice(0, 2));
    }
    // If none of the top-15 road candidates sit near a detected village, probe primaryStreet in that village/postcode!
    const hasPlaceOverlap = pool.some((c) => placeAnchors.some((pa) => distMetersSimple(c, pa) <= 6500));
    if (!hasPlaceOverlap && placeAnchors.length) {
      const extraPlaceHits = [];
      const probed = new Set();
      for (const pa of placeAnchors.slice(0, 3)) {
        const area = [pa.postcode, pa.city].filter(Boolean).join(' ').trim();
        if (!area || probed.has(area.toLowerCase())) continue;
        probed.add(area.toLowerCase());
        const localHits = await queryFor(st, area);
        for (const lh of localHits) {
          if (distMetersSimple(lh, pa) <= 6500) extraPlaceHits.push(lh);
        }
      }
      if (extraPlaceHits.length) {
        pool = filterExact([...pool, ...extraPlaceHits]);
      }
    }
  }

  // If an explicit town/city anchor was resolved (e.g. "Gammel Skørping", "Ravnkilde"), ensure we probe primaryStreet near it
  if (cityAnchor && !pool.some((c) => distMetersSimple(c, cityAnchor) <= 12000)) {
    const cArea = [cityAnchor.postcode, cityAnchor.city || city].filter(Boolean).join(' ').trim();
    if (cArea) {
      const localCityHits = await queryFor(st, cArea);
      if (localCityHits.length) {
        pool = filterExact([...pool, ...localCityHits]);
      }
    }
  }

  if (pool.length === 1 && (hasExplicitArea || neighborHitsByName.size < 2)) return pool[0];

  let best = pool[0];
  let bestScore = -Infinity;
  let bestMatchedNeighbors = 0;
  for (const cand of pool) {
    let score = 0;
    if (postcode && cand.postcode === postcode) score += 14;
    if (postcodeAnchor) {
      const dp = distMetersSimple(cand, postcodeAnchor);
      if (dp <= 12000) score += 16;
      else if (dp <= 22000) score += 6;
      else score -= 18;
    }
    if (cityAnchor) {
      const dc = distMetersSimple(cand, cityAnchor);
      if (dc <= 8000) score += 14;
      else if (dc <= 16000) score += 7;
      else if (dc > 30000) score -= 8;
    }
    if (muniAnchor) {
      const dm = distMetersSimple(cand, muniAnchor);
      if (dm <= 25000) score += 12;
      else if (dm <= 50000) score += 5;
      else score -= 10;
    }
    if (regionId !== 'dk') {
      if (isPointInRegion(cand, regionId)) score += hasExplicitArea ? 2 : 14;
      else if (!hasExplicitArea) score -= 10;
    }
    if (city && cand.city && cand.city.toLowerCase().includes(city.toLowerCase())) score += 8;
    const cityMatchScore = matchPlaceNameInText(cand.city, textLow, textWords);
    score += cityMatchScore;
    if (cand.locality) {
      score += Math.min(5, matchPlaceNameInText(cand.locality, textLow, textWords));
    }
    if (cityMatchScore === 0 && cand.label) {
      // Also check village/town/suburb segments from Nominatim display_name
      const parts = String(cand.label)
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x && x.toLowerCase() !== stLow);
      let bestPart = 0;
      for (const part of parts) {
        const ps = matchPlaceNameInText(part, textLow, textWords);
        if (ps > bestPart) bestPart = ps;
      }
      score += Math.min(6, bestPart);
    }
    const matchedNeighbors = new Set();
    for (const nh of neighborHits) {
      if (distMetersSimple(cand, nh) <= 3500) {
        matchedNeighbors.add(String(nh.name || '').toLowerCase());
      }
    }
    score += matchedNeighbors.size * 5;
    if (placeAnchors.length) {
      let bestPaDist = Infinity;
      for (const pa of placeAnchors) {
        const d = distMetersSimple(cand, pa);
        if (d < bestPaDist) bestPaDist = d;
      }
      if (bestPaDist <= 4500) score += 10;
      else if (bestPaDist <= 7500) score += 6;
    }
    if (score > bestScore) {
      bestScore = score;
      best = cand;
      bestMatchedNeighbors = matchedNeighbors.size;
    }
  }

  // Cross-check guard: when no explicit postcode/municipality confirmed this street, check whether >= 2 distinct
  // neighbor streets (or >= 2 rare nationwide streets with <= 2 hits each) cluster together elsewhere (<= 2.5 km)
  // while `best` matches ZERO of those rare streets (e.g. a square "Store Torv" mapped as "Torvet" in OSM).
  if (!hasExplicitArea && neighborHitsByName.size >= 2) {
    const groups = [...neighborHitsByName.values()];
    const hasCluster = (grpList) => {
      for (let i = 0; i < grpList.length; i++) {
        for (let j = i + 1; j < grpList.length; j++) {
          if (grpList[i].some((a) => grpList[j].some((b) => distMetersSimple(a, b) <= 2500))) return true;
        }
      }
      return false;
    };
    if (bestMatchedNeighbors === 0 && hasCluster(groups)) return null;
    const ultraRare = rareGroups.filter((g) => g.length <= 2);
    if (ultraRare.length >= 2) {
      const matchedRare = ultraRare.filter((g) => g.some((nh) => distMetersSimple(best, nh) <= 3500)).length;
      if (matchedRare === 0 && hasCluster(ultraRare)) return null;
    }
  }

  return best;
}

// --- Overpass API: Exact street-to-street intersection lookup ---

function escapeOverpassRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function fetchOverpassCached(query) {
  const cacheKey = `overpass:${query}`;
  if (geoCache.has(cacheKey)) return geoCache.get(cacheKey);
  if (externalGeoCacheHooks?.get) {
    const ext = externalGeoCacheHooks.get(cacheKey);
    if (ext !== undefined) {
      geoCache.set(cacheKey, ext);
      return ext;
    }
  }
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];
  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      const resp = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: `data=${encodeURIComponent(query)}`,
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (resp.ok) {
        const data = await resp.json();
        geoCache.set(cacheKey, data);
        if (externalGeoCacheHooks?.set) externalGeoCacheHooks.set(cacheKey, data);
        return data;
      }
    } catch {}
  }
  return null;
}

function extractPolylinesFromGeoJson(geojson) {
  if (!geojson || !geojson.type || !Array.isArray(geojson.coordinates)) return [];
  const toPts = (arr) =>
    arr
      .filter((c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
      .map((c) => ({ lat: Number(c[1]), lon: Number(c[0]) }));
  if (geojson.type === 'LineString') {
    const pts = toPts(geojson.coordinates);
    return pts.length >= 2 ? [pts] : [];
  }
  if (geojson.type === 'MultiLineString') {
    return geojson.coordinates.map(toPts).filter((p) => p.length >= 2);
  }
  if (geojson.type === 'Polygon' && Array.isArray(geojson.coordinates[0])) {
    const pts = toPts(geojson.coordinates[0]);
    return pts.length >= 2 ? [pts] : [];
  }
  return [];
}

function projectPointToSegmentMeters(pt, a, b) {
  const cosLat = Math.cos((pt.lat * Math.PI) / 180);
  const ax = (a.lon - pt.lon) * 111320 * cosLat;
  const ay = (a.lat - pt.lat) * 111320;
  const bx = (b.lon - pt.lon) * 111320 * cosLat;
  const by = (b.lat - pt.lat) * 111320;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-6 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  const proj = {
    lat: Number((a.lat + (b.lat - a.lat) * t).toFixed(6)),
    lon: Number((a.lon + (b.lon - a.lon) * t).toFixed(6)),
  };
  const distM = Math.hypot(ax + t * dx, ay + t * dy);
  return { proj, distM, t };
}

function closestPointOnPolylines(pt, polylines) {
  let best = null;
  for (const poly of polylines) {
    for (let i = 0; i < poly.length - 1; i++) {
      const res = projectPointToSegmentMeters(pt, poly[i], poly[i + 1]);
      if (!best || res.distM < best.distM) {
        best = { ...res, poly, segIdx: i };
      }
    }
  }
  return best;
}

function buildSegmentFromProjection(hit, halfSpanM = 40) {
  if (!hit || !hit.poly || hit.poly.length < 2) return null;
  const { poly, segIdx, proj } = hit;

  const walkBack = () => {
    const pts = [];
    let acc = 0;
    let prev = proj;
    for (let i = segIdx; i >= 0; i--) {
      const cur = poly[i];
      const step = distMetersSimple(prev, cur);
      if (acc + step >= halfSpanM && step > 0.5) {
        const frac = (halfSpanM - acc) / step;
        pts.push([
          Number((prev.lat + (cur.lat - prev.lat) * frac).toFixed(6)),
          Number((prev.lon + (cur.lon - prev.lon) * frac).toFixed(6)),
        ]);
        return pts.reverse();
      }
      pts.push([Number(cur.lat.toFixed(6)), Number(cur.lon.toFixed(6))]);
      acc += step;
      prev = cur;
    }
    return pts.reverse();
  };

  const walkFwd = () => {
    const pts = [];
    let acc = 0;
    let prev = proj;
    for (let i = segIdx + 1; i < poly.length; i++) {
      const cur = poly[i];
      const step = distMetersSimple(prev, cur);
      if (acc + step >= halfSpanM && step > 0.5) {
        const frac = (halfSpanM - acc) / step;
        pts.push([
          Number((prev.lat + (cur.lat - prev.lat) * frac).toFixed(6)),
          Number((prev.lon + (cur.lon - prev.lon) * frac).toFixed(6)),
        ]);
        return pts;
      }
      pts.push([Number(cur.lat.toFixed(6)), Number(cur.lon.toFixed(6))]);
      acc += step;
      prev = cur;
    }
    return pts;
  };

  const back = walkBack();
  const fwd = walkFwd();
  const full = [...back, [proj.lat, proj.lon], ...fwd];
  if (full.length < 2) return null;
  const first = full[0];
  const last = full[full.length - 1];
  const span = distMetersSimple({ lat: first[0], lon: first[1] }, { lat: last[0], lon: last[1] });
  return span >= 10 ? full : null;
}

async function nominatimRoadGeometriesInViewbox(streetName, viewboxStr, limit = 20, { dedupe = true } = {}) {
  const st = normalizeStreetToken(streetName);
  if (!st || !viewboxStr) return [];

  const queryOnce = async (qStr) => {
    const params = new URLSearchParams({
      format: 'jsonv2',
      countrycodes: 'dk',
      addressdetails: '1',
      polygon_geojson: '1',
      bounded: '1',
      limit: String(limit),
      viewbox: viewboxStr,
      q: qStr,
    });
    if (!dedupe) params.set('dedupe', '0');
    const data = await fetchJsonSafe(`${NOMINATIM_BASE}?${params.toString()}`);
    if (!Array.isArray(data)) return [];
    const qLow = qStr.toLowerCase();
    const out = [];
    for (const it of data) {
      const roadName = String(it.address?.road || it.name || '').trim();
      const rLow = roadName.toLowerCase();
      if (!roadName || (rLow !== qLow && !rLow.includes(qLow) && !qLow.includes(rLow))) continue;
      const polylines = extractPolylinesFromGeoJson(it.geojson);
      if (polylines.length) {
        out.push({ name: roadName, polylines });
      }
    }
    return out;
  };

  let hits = await queryOnce(st);
  if (!hits.length) {
    for (const alt of danishSpellingVariants(st)) {
      hits = await queryOnce(alt);
      if (hits.length) break;
    }
  }
  return hits;
}

async function nominatimRoadGeometriesNear(streetName, coord, radiusM = 450, limit = 8, opts = {}) {
  if (!coord || !Number.isFinite(coord.lat) || !Number.isFinite(coord.lon)) return [];
  const dLat = radiusM / 111320;
  const dLon = radiusM / (111320 * Math.max(0.2, Math.cos((coord.lat * Math.PI) / 180)));
  const viewbox = [
    (coord.lon - dLon).toFixed(5),
    (coord.lat + dLat).toFixed(5),
    (coord.lon + dLon).toFixed(5),
    (coord.lat - dLat).toFixed(5),
  ].join(',');
  return nominatimRoadGeometriesInViewbox(streetName, viewbox, limit, opts);
}

function viewboxFromPolylines(polylines, padMeters = 450) {
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const poly of polylines) {
    for (const p of poly) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
  }
  if (!Number.isFinite(minLat)) return '';
  const midLat = (minLat + maxLat) / 2;
  const dLat = padMeters / 111320;
  const dLon = padMeters / (111320 * Math.max(0.2, Math.cos((midLat * Math.PI) / 180)));
  return [
    (minLon - dLon).toFixed(5),
    (maxLat + dLat).toFixed(5),
    (maxLon + dLon).toFixed(5),
    (minLat - dLat).toFixed(5),
  ].join(',');
}

function segmentIntersectionPoint(a1, a2, b1, b2) {
  // Exact 2D segment intersection in local lat/lon coordinates
  const dxA = a2.lon - a1.lon;
  const dyA = a2.lat - a1.lat;
  const dxB = b2.lon - b1.lon;
  const dyB = b2.lat - b1.lat;
  const denom = dxA * dyB - dyA * dxB;
  if (Math.abs(denom) < 1e-14) return null;
  const t = ((b1.lon - a1.lon) * dyB - (b1.lat - a1.lat) * dxB) / denom;
  const u = ((b1.lon - a1.lon) * dyA - (b1.lat - a1.lat) * dxA) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return {
      lat: Number((a1.lat + t * dyA).toFixed(6)),
      lon: Number((a1.lon + t * dxA).toFixed(6)),
    };
  }
  return null;
}

function closestPointBetweenPolylines(polysA, polysB, maxDistM = 55) {
  let best = null;
  const padLat = (maxDistM + 60) / 111320;
  const padLon = padLat * 2;
  const bboxOf = (poly) => {
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (const p of poly) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    return { minLat, maxLat, minLon, maxLon };
  };
  const boxesB = polysB.map(bboxOf);

  for (const pA of polysA) {
    const bA = bboxOf(pA);
    for (let bi = 0; bi < polysB.length; bi++) {
      const bB = boxesB[bi];
      if (
        bA.maxLat + padLat < bB.minLat ||
        bA.minLat - padLat > bB.maxLat ||
        bA.maxLon + padLon < bB.minLon ||
        bA.minLon - padLon > bB.maxLon
      ) {
        continue;
      }
      const pB = polysB[bi];
      for (let i = 0; i < pA.length - 1; i++) {
        for (let j = 0; j < pB.length - 1; j++) {
          const cross = segmentIntersectionPoint(pA[i], pA[i + 1], pB[j], pB[j + 1]);
          if (cross) {
            return { pt: cross, distM: 0 };
          }
          const c1 = projectPointToSegmentMeters(pA[i], pB[j], pB[j + 1]);
          if (!best || c1.distM < best.distM) {
            best = {
              pt: { lat: Number(((pA[i].lat + c1.proj.lat) / 2).toFixed(6)), lon: Number(((pA[i].lon + c1.proj.lon) / 2).toFixed(6)) },
              distM: c1.distM,
            };
          }
          const c2 = projectPointToSegmentMeters(pA[i + 1], pB[j], pB[j + 1]);
          if (c2.distM < best.distM) {
            best = {
              pt: { lat: Number(((pA[i + 1].lat + c2.proj.lat) / 2).toFixed(6)), lon: Number(((pA[i + 1].lon + c2.proj.lon) / 2).toFixed(6)) },
              distM: c2.distM,
            };
          }
          const c3 = projectPointToSegmentMeters(pB[j], pA[i], pA[i + 1]);
          if (c3.distM < best.distM) {
            best = {
              pt: { lat: Number(((pB[j].lat + c3.proj.lat) / 2).toFixed(6)), lon: Number(((pB[j].lon + c3.proj.lon) / 2).toFixed(6)) },
              distM: c3.distM,
            };
          }
          const c4 = projectPointToSegmentMeters(pB[j + 1], pA[i], pA[i + 1]);
          if (c4.distM < best.distM) {
            best = {
              pt: { lat: Number(((pB[j + 1].lat + c4.proj.lat) / 2).toFixed(6)), lon: Number(((pB[j + 1].lon + c4.proj.lon) / 2).toFixed(6)) },
              distM: c4.distM,
            };
          }
        }
      }
    }
  }
  return best && best.distM <= maxDistM ? best : null;
}

// Snap an embedded map-center coordinate (e.g. from plan title block) onto the closest matching named road
// via Nominatim bounded GeoJSON geometry, and extract a road-following segment along that road.
export async function snapCoordToNamedRoadOsm(coord, streetCandidates = [], radiusM = 450, { maxSnapM = 320 } = {}) {
  if (!coord || !Number.isFinite(coord.lat) || !Number.isFinite(coord.lon)) return null;
  const wanted = [...new Set((streetCandidates || []).map((s) => normalizeStreetToken(s)).filter((s) => s.length >= 4))].slice(0, 3);
  if (!wanted.length) return null;

  let best = null;
  let bestScore = Infinity;
  for (let rank = 0; rank < wanted.length; rank++) {
    let feats = await nominatimRoadGeometriesNear(wanted[rank], coord, radiusM);
    let hit = feats.length ? closestPointOnPolylines(coord, feats.flatMap((f) => f.polylines)) : null;
    // Long rural OSM ways (2-5 km) can pass right beside coord while their Nominatim centroid sits > radiusM away:
    // retry with a wider 2.5 km fetch viewbox while keeping the exact same strict maxSnapM geometric check!
    if ((!hit || hit.distM > maxSnapM) && radiusM < 2500) {
      const wideFeats = await nominatimRoadGeometriesNear(wanted[rank], coord, 2500, 20, { dedupe: false });
      if (wideFeats.length) {
        const wideHit = closestPointOnPolylines(coord, wideFeats.flatMap((f) => f.polylines));
        if (wideHit && (!hit || wideHit.distM < hit.distM)) {
          feats = wideFeats;
          hit = wideHit;
        }
      }
    }
    if (!hit || hit.distM > maxSnapM) continue;
    const score = hit.distM + rank * 120;
    if (score < bestScore) {
      bestScore = score;
      best = {
        lat: hit.proj.lat,
        lon: hit.proj.lon,
        roadName: feats[0].name,
        distFromCoordM: Math.round(hit.distM),
        segment: buildSegmentFromProjection(hit, 40),
      };
      // If rank 0 (primary street) matched right nearby, no need to burn extra API calls
      if (rank === 0 && hit.distM <= 260) break;
    }
  }
  return best;
}

export async function findOsmIntersection(streetA, streetB, nearLat, nearLon, radiusM = 6000, { skipOverpass = false } = {}) {
  const a = normalizeStreetToken(streetA);
  const b = normalizeStreetToken(streetB);
  if (!a || !b || !Number.isFinite(nearLat) || !Number.isFinite(nearLon)) return null;

  // Primary path: Nominatim bounded GeoJSON polylines with dedupe=0 and bidirectional tight-bbox re-query
  // (critical when road A is a long rural highway with >30 OSM segments so limit=30 stops before the town junction!)
  const anchor = { lat: nearLat, lon: nearLon };
  const geoRadius = Math.min(radiusM, 7500);
  const featsA = await nominatimRoadGeometriesNear(a, anchor, geoRadius, 30, { dedupe: false });
  if (featsA.length) {
    const polysA = featsA.flatMap((f) => f.polylines);
    const tightBox = viewboxFromPolylines(polysA, 500);
    let featsB = tightBox
      ? await nominatimRoadGeometriesInViewbox(b, tightBox, 30, { dedupe: false })
      : await nominatimRoadGeometriesNear(b, anchor, geoRadius, 30, { dedupe: false });
    if (!featsB.length) {
      featsB = await nominatimRoadGeometriesNear(b, anchor, geoRadius, 30, { dedupe: false });
    }
    if (featsB.length) {
      const polysB = featsB.flatMap((f) => f.polylines);
      let cross = closestPointBetweenPolylines(polysA, polysB, 55);
      let usedPolysA = polysA;
      // If road A was truncated by limit=30 before reaching road B, re-query road A tightly around road B!
      if (!cross) {
        const tightBoxB = viewboxFromPolylines(polysB, 500);
        if (tightBoxB) {
          const featsA2 = await nominatimRoadGeometriesInViewbox(a, tightBoxB, 30, { dedupe: false });
          if (featsA2.length) {
            const polysA2 = featsA2.flatMap((f) => f.polylines);
            cross = closestPointBetweenPolylines(polysA2, polysB, 55);
            if (cross) usedPolysA = polysA2;
          }
        }
      }
      if (cross) {
        const projA = closestPointOnPolylines(cross.pt, usedPolysA);
        const crossSegment = projA ? buildSegmentFromProjection(projA, 35) : null;
        return {
          lat: cross.pt.lat,
          lon: cross.pt.lon,
          label: `${featsA[0].name || a} & ${featsB[0].name || b}`,
          crossSegment,
        };
      }
    }
  }
  if (skipOverpass) return null;

  const q = `[out:json][timeout:8];
(
  way(around:${radiusM},${nearLat.toFixed(5)},${nearLon.toFixed(5)})["highway"]["name"~"^${escapeOverpassRegex(a)}$",i];
  way(around:${radiusM},${nearLat.toFixed(5)},${nearLon.toFixed(5)})["highway"]["name"~"^${escapeOverpassRegex(b)}$",i];
);
out body geom;`;

  const data = await fetchOverpassCached(q);

  const ways = (data?.elements || []).filter((e) => e.type === 'way' && Array.isArray(e.geometry));
  const waysA = ways.filter((w) => String(w.tags?.name || '').toLowerCase() === a.toLowerCase());
  const waysB = ways.filter((w) => String(w.tags?.name || '').toLowerCase() === b.toLowerCase());
  if (!waysA.length || !waysB.length) return null;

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
    const crossSegment = buildCrossSegmentAroundPoint({ lat: avgLat, lon: avgLon }, waysA);
    return {
      lat: Number(avgLat.toFixed(6)),
      lon: Number(avgLon.toFixed(6)),
      label: `${a} & ${b}`,
      crossSegment,
    };
  }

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
    const crossSegment = buildCrossSegmentAroundPoint(bestPair, waysA);
    return {
      lat: Number(bestPair.lat.toFixed(6)),
      lon: Number(bestPair.lon.toFixed(6)),
      label: `${a} & ${b}`,
      crossSegment,
    };
  }
  return null;
}

// Build a ~60 m road-following segment centered on an intersection point along one of the OSM ways
function buildCrossSegmentAroundPoint(pt, ways, halfSpanM = 35) {
  if (!pt || !Array.isArray(ways) || !ways.length) return null;
  let bestWay = null;
  let bestIdx = -1;
  let bestD = Infinity;
  for (const w of ways) {
    const g = w.geometry || [];
    for (let i = 0; i < g.length; i++) {
      const d = distMetersSimple(pt, g[i]);
      if (d < bestD) {
        bestD = d;
        bestWay = g;
        bestIdx = i;
      }
    }
  }
  if (!bestWay || bestWay.length < 2 || bestD > 55) return null;
  const pickAt = (dir) => {
    let acc = 0;
    let prev = bestWay[bestIdx];
    for (let i = bestIdx + dir; i >= 0 && i < bestWay.length; i += dir) {
      const cur = bestWay[i];
      const step = distMetersSimple(prev, cur);
      if (acc + step >= halfSpanM && step > 0.5) {
        const t = (halfSpanM - acc) / step;
        return [
          Number((prev.lat + (cur.lat - prev.lat) * t).toFixed(6)),
          Number((prev.lon + (cur.lon - prev.lon) * t).toFixed(6)),
        ];
      }
      acc += step;
      prev = cur;
    }
    return [Number(prev.lat.toFixed(6)), Number(prev.lon.toFixed(6))];
  };
  const pBack = pickAt(-1);
  const pFwd = pickAt(1);
  const span = distMetersSimple({ lat: pBack[0], lon: pBack[1] }, { lat: pFwd[0], lon: pFwd[1] });
  if (span < 12) return null;
  return [pBack, [Number(pt.lat.toFixed(6)), Number(pt.lon.toFixed(6))], pFwd];
}

// Auto-georeference a PDF map using 2+ distinct map text labels (towns/villages/short streets/intersections with known (nx,ny) on page)
// verified against a 3rd label when available so misaligned overlays are rejected!
export async function findAnchorPairsFromPdfLabels(
  mapLabels,
  anchorCenter,
  { municipality = '', postcode = '', searchRadiusM = 14000 } = {}
) {
  if (!Array.isArray(mapLabels) || mapLabels.length < 2 || !anchorCenter) return [];
  const skipRe =
    /^(?:stk|skt|noter|signatur|eksist|nyt|flyttet|rampe|omkørsel|omkørselsrute|arbejdsområde|arbejdskørsel|gennemkørsel|kommune|dato|proj|tegnet|kontrol|godk|rev|afmærkning|delvist|spærret|tilladt|blind|vej|uge|kl|dd|rediger|skilteplan|skilteplanen|standardkort|hjælp|kontakt|dataforsyningen|geodatastyrelsen|geodanmark|projekter|skilte|tekst|tegn|etape|papirformat|regionalbus|lokalbus|bybus|ekspresbus|expresbus|stoppesteder|biforløb|powered|mapcentia)$/i;

  // Deduplicate and pick clean geographic label candidates inside the map area (avoid legend on far right/bottom)
  const seen = new Set();
  const candidates = [];
  for (const lb of mapLabels) {
    const txt = String(lb?.text || '').replace(/\s+/g, ' ').trim();
    if (txt.length < 4 || txt.length > 36) continue;
    if (lb.nx > 0.88 || lb.ny > 0.90 || (lb.nx > 0.56 && lb.ny > 0.82)) continue;
    if (/\d/.test(txt) || /[/:=()]/.test(txt)) continue;
    if (!/^[A-ZÆØÅ]/.test(txt)) continue;
    const first = txt.split(/\s+/)[0];
    if (skipRe.test(first) || skipRe.test(txt)) continue;
    const key = txt.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ text: txt, nx: lb.nx, ny: lb.ny });
  }
  if (candidates.length < 2) return [];

  // Prefer non-street place names (towns/villages like "Øster Jølby", "Erslev") first because they are point-like,
  // followed by street labels spatially well separated on the page
  const placeFirst = [...candidates].sort((a, b) => {
    const aRoad = STRICT_ROAD_SUFFIX_RE.test(a.text) ? 1 : 0;
    const bRoad = STRICT_ROAD_SUFFIX_RE.test(b.text) ? 1 : 0;
    return aRoad - bRoad;
  });

  // Pick up to 12 well-separated candidates on the PDF page
  const picked = [];
  for (const c of placeFirst) {
    if (picked.every((p) => Math.hypot(p.nx - c.nx, p.ny - c.ny) >= 0.07)) {
      picked.push(c);
      if (picked.length >= 12) break;
    }
  }
  if (picked.length < 2) return [];

  const matched = [];
  const effRadiusM = Math.max(4000, Math.min(24000, Number(searchRadiusM) || 14000));
  const dLat = effRadiusM / 111320;
  const dLon = effRadiusM / (111320 * Math.max(0.2, Math.cos((anchorCenter.lat * Math.PI) / 180)));
  const anchorViewbox = [
    (anchorCenter.lon - dLon).toFixed(5),
    (anchorCenter.lat + dLat).toFixed(5),
    (anchorCenter.lon + dLon).toFixed(5),
    (anchorCenter.lat - dLat).toFixed(5),
  ].join(',');

  for (const c of picked.slice(0, 11)) {
    const variants = [c.text, ...danishSpellingVariants(c.text)];
    let bestClose = null;
    for (const v of variants) {
      const params = new URLSearchParams({
        format: 'jsonv2',
        countrycodes: 'dk',
        addressdetails: '1',
        bounded: '1',
        limit: '5',
        viewbox: anchorViewbox,
        q: v,
      });
      const raw = await fetchJsonSafe(`${NOMINATIM_BASE}?${params.toString()}`);
      const hits = Array.isArray(raw)
        ? raw
            .map((it) => {
              const lat = Number(it.lat);
              const lon = Number(it.lon);
              if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
              const addr = it.address || {};
              let bboxSpanM = Infinity;
              if (Array.isArray(it.boundingbox) && it.boundingbox.length === 4) {
                const sLat = Number(it.boundingbox[0]);
                const nLat = Number(it.boundingbox[1]);
                const wLon = Number(it.boundingbox[2]);
                const eLon = Number(it.boundingbox[3]);
                if ([sLat, nLat, wLon, eLon].every(Number.isFinite)) {
                  bboxSpanM = distMetersSimple({ lat: sLat, lon: wLon }, { lat: nLat, lon: eLon });
                }
              }
              return {
                lat: Number(lat.toFixed(6)),
                lon: Number(lon.toFixed(6)),
                name: addr.road || it.name || String(it.display_name || '').split(',')[0].trim(),
                type: it.type || '',
                bboxSpanM,
              };
            })
            .filter(Boolean)
        : [];
      const vLow = v.toLowerCase();
      const close = hits
        .filter((h) => {
          const d = distMetersSimple(h, anchorCenter);
          const nm = String(h.name || '').toLowerCase();
          return d <= effRadiusM + 2000 && (nm === vLow || nm.includes(vLow) || vLow.includes(nm));
        })
        .sort((a, b) => {
          const aPlace = /village|hamlet|isolated_dwelling|town|suburb|city|locality/i.test(a.type) ? 0 : 1;
          const bPlace = /village|hamlet|isolated_dwelling|town|suburb|city|locality/i.test(b.type) ? 0 : 1;
          return aPlace - bPlace || distMetersSimple(a, anchorCenter) - distMetersSimple(b, anchorCenter);
        });
      if (close.length) {
        bestClose = close[0];
        break;
      }
    }
    if (bestClose) {
      const isPlace = /village|hamlet|isolated_dwelling|town|suburb|city|locality/i.test(bestClose.type);
      const isShortRoad = !isPlace && bestClose.bboxSpanM <= 650;
      matched.push({
        text: c.text,
        planPt: { x: c.nx, y: c.ny },
        geoPt: { lat: bestClose.lat, lon: bestClose.lon },
        isPlace,
        isShortRoad,
      });
    }
  }

  // Upgrade street-label pairs sitting close together on the plan into exact OSM road intersections
  // (pins exact coordinates on long roads where Nominatim's road midpoint can sit kilometers away!)
  const roadAnchors = matched.filter((m) => !m.isPlace && STRICT_ROAD_SUFFIX_RE.test(m.text));
  if (roadAnchors.length >= 2) {
    const pairCands = [];
    for (let i = 0; i < roadAnchors.length; i++) {
      for (let j = i + 1; j < roadAnchors.length; j++) {
        const pd = Math.hypot(
          roadAnchors[i].planPt.x - roadAnchors[j].planPt.x,
          roadAnchors[i].planPt.y - roadAnchors[j].planPt.y
        );
        if (pd >= 0.04 && pd <= 0.32) {
          pairCands.push({ a: roadAnchors[i], b: roadAnchors[j], pd });
        }
      }
    }
    pairCands.sort((x, y) => x.pd - y.pd);
    const seenIx = new Set();
    for (const pair of pairCands.slice(0, 4)) {
      const ix = await findOsmIntersection(
        pair.a.text,
        pair.b.text,
        anchorCenter.lat,
        anchorCenter.lon,
        Math.min(8000, effRadiusM),
        { skipOverpass: true }
      );
      if (ix) {
        const key = `${ix.lat.toFixed(4)},${ix.lon.toFixed(4)}`;
        if (seenIx.has(key)) continue;
        seenIx.add(key);
        matched.push({
          text: `${pair.a.text} × ${pair.b.text}`,
          planPt: {
            x: (pair.a.planPt.x + pair.b.planPt.x) / 2,
            y: (pair.a.planPt.y + pair.b.planPt.y) / 2,
          },
          geoPt: { lat: ix.lat, lon: ix.lon },
          isPlace: false,
          isIntersection: true,
        });
      }
    }
  }

  return matched;
}

// --- Full deterministic location resolution pipeline (zero AI, zero paid keys, zero 401 DAWA) ---

// Compute arc-length midpoint of a [[lat, lon], ...] polyline
function polylineArcMidpoint(pts) {
  if (!Array.isArray(pts) || !pts.length) return null;
  if (pts.length === 1) return { lat: pts[0][0], lon: pts[0][1] };
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + distMetersSimple({ lat: pts[i - 1][0], lon: pts[i - 1][1] }, { lat: pts[i][0], lon: pts[i][1] }));
  }
  const half = cum[cum.length - 1] / 2;
  for (let i = 1; i < pts.length; i++) {
    if (cum[i] >= half) {
      const segLen = Math.max(1e-6, cum[i] - cum[i - 1]);
      const t = (half - cum[i - 1]) / segLen;
      return {
        lat: Number((pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t).toFixed(6)),
        lon: Number((pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t).toFixed(6)),
      };
    }
  }
  const m = pts[Math.floor(pts.length / 2)];
  return { lat: m[0], lon: m[1] };
}

// Fetch driving road geometry between two endpoints via public OSRM (cached via fetchJsonSafe, graceful fallback)
async function routeRoadPolylineOsrm(pA, pB) {
  if (!pA || !pB) return null;
  const directM = distMetersSimple(pA, pB);
  if (directM < 80 || directM > 12000) return null;
  const url = `https://router.project-osrm.org/route/v1/driving/${pA.lon.toFixed(6)},${pA.lat.toFixed(6)};${pB.lon.toFixed(6)},${pB.lat.toFixed(6)}?overview=full&geometries=geojson`;
  const data = await fetchJsonSafe(url, 5000);
  const route = data?.routes?.[0];
  const coords = route?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  // Reject huge detours (> 2.4x straight-line distance) that mean the road is disconnected
  if (Number(route.distance || 0) > directM * 2.4 + 400) return null;
  const pts = coords.map(([lon, lat]) => [Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
  const mid = polylineArcMidpoint(pts);
  return { pts, mid };
}

export async function resolveClosureWithOpenGeo(parsed, { onProgress, regionId = 'dk', geoAnchor = null } = {}) {
  const report = (msg) => {
    if (typeof onProgress === 'function') onProgress(msg);
  };

  let postcode = parsed.postcode || '';
  let city = parsed.city || '';
  let municipality = parsed.municipality || '';
  const primaryStreet = parsed.primaryStreet || '';
  const rawText = parsed.rawText || '';

  // Resolve municipality anchor first when present (e.g. "Morsø Kommune") so we can cross-check postcodes & streets!
  let muniAnchor = null;
  if (municipality) {
    report(`Slår kommune "${municipality}" op i OpenStreetMap...`);
    const mHits = await photonSearchDk(`${municipality} Danmark`, 3);
    muniAnchor = mHits[0] || (await nominatimSearchDk(`${municipality}, Danmark`, 3))[0] || null;
    // If a verified GeoPDF anchor disagrees with a copy-pasted CAD title-block municipality (> 45 km away), trust the GeoPDF!
    if (geoAnchor && muniAnchor && distMetersSimple(muniAnchor, geoAnchor) > 45000) {
      muniAnchor = null;
      municipality = '';
    }
  }

  // Resolve postcode anchor strictly when postcode is given (verifies the 4-digit number is an actual Danish postcode!)
  let postcodeAnchor = null;
  if (postcode) {
    const pcHits = await photonSearchDk(`${postcode} Danmark`, 4);
    let pcHit = pcHits.find((h) => h.postcode === postcode) || null;
    if (!pcHit) {
      const nomPcHits = await nominatimSearchDk(`${postcode}, Danmark`, 4);
      pcHit = nomPcHits.find((h) => h.postcode === postcode) || null;
    }
    if (!pcHit) {
      // 4-digit number (e.g. 9306, 1688, 3710) is NOT a valid Danish postcode in OSM -> discard so it never hijacks lookup!
      postcode = '';
      if (parsed.postcodes?.[0]?.city && city === parsed.postcodes[0].city) city = '';
    } else if (geoAnchor && distMetersSimple(pcHit, geoAnchor) > 35000) {
      postcode = '';
      city = '';
    } else if (muniAnchor && distMetersSimple(pcHit, muniAnchor) > 65000) {
      // Cross-check failed: 4-digit number is > 65 km from named municipality (e.g. municipal road code) -> discard!
      postcode = '';
      city = '';
    } else if (
      regionId !== 'dk' &&
      !parsed.postcodes?.[0]?.city &&
      !parsed.fileNameHints?.postcodes?.length &&
      !isPointInRegion(pcHit, regionId)
    ) {
      // Stray cityless 4-digit OCR number (e.g. parcel/house ID "3230") pointing outside the chosen region -> discard!
      postcode = '';
    } else if (
      !parsed.postcodes?.[0]?.city &&
      !parsed.fileNameHints?.postcodes?.length &&
      !/postnr/i.test(rawText) &&
      parsed.streetCandidates.length >= 2
    ) {
      // Unlabelled, cityless 4-digit OCR number (e.g. parcel/house ID "3230"): verify at least one plan street actually exists in that postcode!
      let matchedInPc = false;
      for (const st of parsed.streetCandidates.slice(0, 2)) {
        const hits = await nominatimSearchDk(`${st} ${postcode}`, 3);
        if (hits.some((h) => h.postcode === postcode || distMetersSimple(h, pcHit) <= 8000)) {
          matchedInPc = true;
          break;
        }
      }
      if (!matchedInPc) {
        postcode = '';
      } else {
        postcodeAnchor = pcHit;
        if (!city && pcHit.city) city = pcHit.city;
      }
    } else {
      postcodeAnchor = pcHit;
      if (!city && pcHit.city) city = pcHit.city;
    }
  }
  if (!postcodeAnchor && geoAnchor) {
    postcodeAnchor = { lat: geoAnchor.lat, lon: geoAnchor.lon, postcode: '', city: '', label: 'GeoPDF' };
  }

  // Helper to resolve a Danish settlement/town/village (trying Danish spelling variants like aa <-> å)
  const resolveSettlementDk = async (placeName, nearCenter = null) => {
    const p = normalizeStreetToken(placeName);
    if (!p || p.length < 3) return null;
    const isSettlement = (h) => /village|hamlet|isolated_dwelling|town|suburb|city|locality|administrative|quarter|neighbourhood/i.test(h.type);
    const variants = [p, ...danishSpellingVariants(p)];
    let best = null;
    for (const v of variants) {
      const hits = await nominatimSearchDk(v, 6, { regionId, bounded: regionId !== 'dk' });
      const pool = hits.filter(isSettlement);
      const use = pool.length ? pool : hits;
      if (use.length) {
        if (nearCenter) {
          use.sort((a, b) => distMetersSimple(a, nearCenter) - distMetersSimple(b, nearCenter));
        }
        best = use[0];
        break;
      }
    }
    if (!best && regionId !== 'dk') {
      for (const v of variants) {
        const dkHits = await nominatimSearchDk(v, 5, { regionId: 'dk', bounded: false });
        const pool = dkHits.filter(isSettlement);
        const use = pool.length ? pool : dkHits;
        if (use.length) {
          if (nearCenter) use.sort((a, b) => distMetersSimple(a, nearCenter) - distMetersSimple(b, nearCenter));
          best = use[0];
          break;
        }
      }
    }
    return best;
  };

  // Resolve explicit city/town anchor when no verified postcodeAnchor exists (e.g. "Skindbjergvej, Gammel Skørping", "Ravnkilde")
  let cityAnchor = null;
  if (city && !postcodeAnchor) {
    const cHit = await resolveSettlementDk(city, muniAnchor);
    if (cHit && (!muniAnchor || distMetersSimple(cHit, muniAnchor) <= 45000)) {
      cityAnchor = cHit;
    }
  }

  const result = {
    method: '',
    confidence: 'low',
    postcode,
    city,
    municipality,
    primaryStreet,
    center: null,
    endpoints: [],
    labels: [],
    notes: [],
  };

  // Strategy 1: House number interval (e.g. "Bredgade mellem nr. 10 og 24, 9610 Nørager", "Ndr Truevej 3-23")
  if (parsed.houseNumberRange) {
    const st = primaryStreet || parsed.houseNumberRange.street;
    const fromNr = parsed.houseNumberRange.from;
    const toNr = parsed.houseNumberRange.to;
    report(`Slår husnumre ${st} nr. ${fromNr} og ${toNr} op i OpenStreetMap...`);

    const lookupRangeEnd = async (nrStr) => {
      const exact = await lookupHouseAddress(st, nrStr, { postcode, city, regionId, requireExactHouse: true });
      if (exact) return exact;
      // If an exact Danish house number is missing from OSM (e.g. Nordre Truevej 3), try closest same-street neighbor (±2, ±1, ±4)
      const num = parseInt(nrStr, 10);
      if (Number.isFinite(num) && num >= 1) {
        const offsets = [-2, 2, -1, 1, 4, -4];
        for (const d of offsets) {
          const alt = num + d;
          if (alt < 1 || String(alt) === String(fromNr) || String(alt) === String(toNr)) continue;
          const nearHit = await lookupHouseAddress(st, String(alt), { postcode, city, regionId, requireExactHouse: true });
          if (nearHit) return nearHit;
        }
      }
      return null;
    };

    let [pA, pB] = await Promise.all([lookupRangeEnd(fromNr), lookupRangeEnd(toNr)]);

    // If only one house number exists in OSM and the missing number is a low start number (<= 5) with a nearby town anchor
    // (e.g. "Ndr Truevej 3-23" in Vebbestrup where nr. 23 exists and nr. 1-5 are at the town entrance), snap town anchor onto that road!
    if ((pA && !pB) || (!pA && pB)) {
      const found = pA || pB;
      const missingNum = parseInt(pA ? toNr : fromNr, 10);
      const roadName = found.name || st;
      if (cityAnchor && Number.isFinite(missingNum) && missingNum <= 5 && distMetersSimple(cityAnchor, found) <= 1800) {
        const townSnap = await snapCoordToNamedRoadOsm(cityAnchor, [roadName], 1500, { maxSnapM: 900 });
        if (townSnap) {
          const spanM = distMetersSimple(townSnap, found);
          if (spanM >= 50 && spanM <= 1800) {
            const townEnd = {
              lat: townSnap.lat,
              lon: townSnap.lon,
              name: roadName,
              postcode: found.postcode || cityAnchor.postcode || postcode,
              city: cityAnchor.city || found.city || city,
              label: `${roadName} (${city})`,
            };
            if (!pA) pA = townEnd;
            else pB = townEnd;
          }
        }
      }
    }

    if (pA && pB) {
      result.method = 'OpenStreetMap husnummer-interval';
      result.confidence = 'high';
      result.primaryStreet = pA.name || pB.name || st;
      result.postcode = pA.postcode || pB.postcode || postcode;
      result.city = pA.city || pB.city || city;
      const routed = await routeRoadPolylineOsrm(pA, pB);
      result.endpoints = routed
        ? routed.pts
        : [
            [pA.lat, pA.lon],
            [pB.lat, pB.lon],
          ];
      result.center = routed?.mid || { lat: (pA.lat + pB.lat) / 2, lon: (pA.lon + pB.lon) / 2 };
      result.labels = [pA.label, pB.label];
      return result;
    }

    // If only one exact house number was found on the right street, center cleanly on it instead of guessing a random road midpoint!
    const singleFound = pA || pB;
    if (singleFound) {
      const roadName = singleFound.name || st;
      result.method = 'OpenStreetMap husnummer (delvis interval)';
      result.confidence = 'medium';
      result.primaryStreet = roadName;
      result.postcode = singleFound.postcode || postcode;
      result.city = singleFound.city || city;
      result.center = { lat: singleFound.lat, lon: singleFound.lon };
      result.labels = [singleFound.label];
      const snapped = await snapCoordToNamedRoadOsm(result.center, [roadName], 220);
      if (snapped && snapped.distFromCoordM <= 120 && Array.isArray(snapped.segment) && snapped.segment.length >= 2) {
        result.endpoints = snapped.segment;
      }
      result.notes.push(`Kun det ene husnummer (${singleFound.label}) fandtes i OpenStreetMap — træk i punkterne for at sætte hele strækningen.`);
      return result;
    }
  }

  // Strategy 2: Between two cross streets (e.g. "Gislumvej mellem Svoldrupvej og Herredsvej")
  if (parsed.betweenStreets && (primaryStreet || parsed.betweenStreets.mainStreet)) {
    const mainSt = primaryStreet || parsed.betweenStreets.mainStreet;
    report(`Slår "${mainSt}" og tværvejene op i OpenStreetMap...`);
    const anchor =
      (await lookupStreetDisambiguated(
        mainSt,
        [parsed.betweenStreets.fromStreet, parsed.betweenStreets.toStreet, ...parsed.streetCandidates],
        { postcode, city, municipality, muniAnchor, postcodeAnchor, regionId, rawText }
      )) || postcodeAnchor || muniAnchor;
    if (anchor) {
      const [jA, jB] = await Promise.all([
        findOsmIntersection(mainSt, parsed.betweenStreets.fromStreet, anchor.lat, anchor.lon, 8000),
        findOsmIntersection(mainSt, parsed.betweenStreets.toStreet, anchor.lat, anchor.lon, 8000),
      ]);
      if (jA && jB) {
        result.method = 'OpenStreetMap tværvejskryds';
        result.confidence = 'high';
        result.primaryStreet = anchor.name || mainSt;
        result.postcode = anchor.postcode || postcode;
        result.city = anchor.city || city;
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
        result.method = 'OpenStreetMap enkelt kryds';
        result.confidence = 'medium';
        result.primaryStreet = anchor.name || mainSt;
        result.postcode = anchor.postcode || postcode;
        result.city = anchor.city || city;
        result.center = { lat: hit.lat, lon: hit.lon };
        result.labels = [hit.label];
        result.notes.push('Kun ét af de to kryds blev fundet automatisk — finjustér på kortet eller via 2-punkts overlay.');
        return result;
      }
    }
  }

  // Strategy 3: Direct GPS / UTM coordinates found in document (e.g. GIS/Skilteplanen title block) —
  // runs BEFORE ambiguous singleHouseNumber so an OCR stray digit after a road name can never override exact embedded coordinates!
  if (parsed.coords) {
    const snapCands = [primaryStreet, ...parsed.streetCandidates].filter(Boolean);
    const snapped = snapCands.length ? await snapCoordToNamedRoadOsm(parsed.coords, snapCands, 450) : null;
    if (snapped) {
      result.method = `Indlejret koordinat (${parsed.coords.source}) + OSM-vejsnap`;
      result.confidence = 'high';
      result.primaryStreet = snapped.roadName || primaryStreet;
      result.center = { lat: snapped.lat, lon: snapped.lon };
      result.labels = [`${snapped.roadName} (${snapped.lat}, ${snapped.lon})`];
      if (Array.isArray(snapped.segment) && snapped.segment.length >= 2) {
        result.endpoints = snapped.segment;
      }
      return result;
    }
    result.method = `Indlejret koordinat (${parsed.coords.source})`;
    result.confidence = 'medium';
    result.center = { lat: parsed.coords.lat, lon: parsed.coords.lon };
    result.labels = [`${parsed.coords.lat}, ${parsed.coords.lon}`];
    return result;
  }

  // Strategy 4: Single house number (prefers exact alphanumeric/specific house-number matches nationwide,
  // otherwise respects regionId and multi-street context when no postcode/city is given!)
  if (parsed.singleHouseNumber) {
    const st = primaryStreet || parsed.singleHouseNumber.street;
    const nr = parsed.singleHouseNumber.number;
    let hPostcode = postcode;
    let hCity = city;
    let hit = null;

    // Specific alphanumeric house numbers (e.g. "59F", "12B") are often unique in Denmark — check exact match first!
    if (!hPostcode && !hCity && !municipality && /[A-Z]$/.test(nr)) {
      hit = await lookupHouseAddress(st, nr, { regionId, requireExactHouse: true });
      if (!hit && regionId !== 'dk') {
        hit = await lookupHouseAddress(st, nr, { regionId: 'dk', requireExactHouse: true });
      }
    }

    if (!hit) {
      if (!hPostcode && !hCity && !municipality && parsed.streetCandidates.length >= 2) {
        const disamb = await lookupStreetDisambiguated(st, parsed.streetCandidates, { regionId, rawText });
        if (disamb) {
          hPostcode = disamb.postcode || '';
          hCity = disamb.city || '';
        }
      }
      report(`Slår ${st} ${nr} op i OpenStreetMap...`);
      hit = await lookupHouseAddress(st, nr, {
        postcode: hPostcode,
        city: hCity,
        regionId,
      });
    }
    if (hit) {
      result.method = 'OpenStreetMap adresseopslag';
      result.confidence = 'medium';
      result.primaryStreet = hit.name || st;
      result.postcode = hit.postcode || hPostcode || postcode;
      result.city = hit.city || hCity || city;
      result.center = { lat: hit.lat, lon: hit.lon };
      result.labels = [hit.label];
      const snapped = await snapCoordToNamedRoadOsm(result.center, [result.primaryStreet], 220);
      if (snapped && snapped.distFromCoordM <= 120 && Array.isArray(snapped.segment) && snapped.segment.length >= 2) {
        result.endpoints = snapped.segment;
      }
      result.notes.push('Enkelt husnummer fundet — finjustér evt. spærringen ved at trække i punkterne på kortet.');
      return result;
    }
  }

  // Strategy 5: Explicit street intersection (e.g. "Kirkegade / Egevej" or "Aalborgvej / Tvoruphøjevej")
  if (parsed.junctions?.length) {
    const [nameA, nameB] = parsed.junctions[0];
    report(`Finder krydset ${nameA} & ${nameB} i OpenStreetMap...`);
    const anchor =
      (await lookupStreetDisambiguated(nameA, [nameB, ...parsed.streetCandidates], {
        postcode,
        city,
        municipality,
        muniAnchor,
        postcodeAnchor,
        regionId,
        rawText,
      })) ||
      (await lookupStreetDisambiguated(nameB, [nameA, ...parsed.streetCandidates], {
        postcode,
        city,
        municipality,
        muniAnchor,
        postcodeAnchor,
        regionId,
        rawText,
      })) ||
      postcodeAnchor ||
      muniAnchor;
    if (anchor) {
      const j = await findOsmIntersection(nameA, nameB, anchor.lat, anchor.lon, 14000);
      if (j) {
        result.method = 'OpenStreetMap vejkryds';
        result.confidence = 'high';
        result.primaryStreet = `${nameA} / ${nameB}`;
        result.postcode = anchor.postcode || postcode;
        result.city = anchor.city || city;
        result.center = { lat: j.lat, lon: j.lon };
        result.labels = [j.label];
        if (Array.isArray(j.crossSegment) && j.crossSegment.length >= 2) {
          result.endpoints = j.crossSegment;
        }
        return result;
      }
    }
  }

  // Strategy 5b: Bus-detour between two named settlements/villages (e.g. "Omkørsel: Oue Vive" / "Omkørsel Valsgaard-Hobro")
  // Activates only when there is no explicit filename/labeled/house/junction closure street.
  if (
    (parsed.betweenPlaces || parsed.unservedStop) &&
    !parsed.fileNameHints?.streets?.length &&
    !(parsed.labeledStreets || []).filter((s) => !(parsed.detourStreets || []).some((d) => d.toLowerCase() === s.toLowerCase())).length
  ) {
    if (parsed.betweenPlaces) {
      const [nameA, nameB] = parsed.betweenPlaces;
      report(`Slår omkørselsstrækning mellem "${nameA}" og "${nameB}" op i OpenStreetMap...`);
      const pA = await resolveSettlementDk(nameA, muniAnchor);
      const pB = await resolveSettlementDk(nameB, pA || muniAnchor);
      if (pA && pB) {
        const spanM = distMetersSimple(pA, pB);
        if (spanM >= 350 && spanM <= 18000) {
          const midAB = { lat: (pA.lat + pB.lat) / 2, lon: (pA.lon + pB.lon) / 2 };
          let pStop = null;
          if (parsed.unservedStop) {
            const candStop = await resolveSettlementDk(parsed.unservedStop, midAB);
            if (candStop && distMetersSimple(candStop, midAB) <= Math.max(4000, spanM * 1.1)) {
              pStop = candStop;
            }
          }
          let pts = [];
          let centerPt = pStop ? { lat: pStop.lat, lon: pStop.lon } : null;
          const rDirect = await routeRoadPolylineOsrm(pA, pB);
          if (pStop) {
            // If the direct road A -> B already passes within 900 m of the unserved hamlet/stop,
            // keep the direct main road instead of making a spur U-turn into the hamlet's side lane!
            let directDistToStop = Infinity;
            if (rDirect?.pts?.length) {
              for (const [lat, lon] of rDirect.pts) {
                const d = distMetersSimple({ lat, lon }, pStop);
                if (d < directDistToStop) directDistToStop = d;
              }
            }
            if (rDirect && directDistToStop <= 900) {
              pts = rDirect.pts;
              centerPt = rDirect.mid;
            } else {
              const [r1, r2] = await Promise.all([routeRoadPolylineOsrm(pA, pStop), routeRoadPolylineOsrm(pStop, pB)]);
              if (r1 && r2) {
                pts = [...r1.pts, ...r2.pts.slice(1)];
                centerPt = polylineArcMidpoint(pts);
              } else {
                pts = rDirect ? rDirect.pts : [[pA.lat, pA.lon], [pStop.lat, pStop.lon], [pB.lat, pB.lon]];
                centerPt = rDirect?.mid || { lat: pStop.lat, lon: pStop.lon };
              }
            }
          } else {
            if (rDirect) {
              pts = rDirect.pts;
              centerPt = rDirect.mid;
            } else {
              pts = [[pA.lat, pA.lon], [pB.lat, pB.lon]];
              centerPt = midAB;
            }
          }
          result.method = pStop ? 'OpenStreetMap by-til-by (ikke-betjent stop)' : 'OpenStreetMap by-til-by strækning';
          result.confidence = pStop ? 'high' : 'medium';
          result.primaryStreet = pStop ? `${nameA} – ${parsed.unservedStop} – ${nameB}` : `${nameA} – ${nameB}`;
          result.postcode = pStop?.postcode || pA.postcode || postcode;
          result.city = pStop?.city || pA.city || city || nameA;
          result.center = centerPt;
          result.endpoints = pts;
          result.labels = [pA.label, ...(pStop ? [pStop.label] : []), pB.label];
          return result;
        }
      }
    }
    if (!primaryStreet && parsed.unservedStop) {
      const pStop = await resolveSettlementDk(parsed.unservedStop, muniAnchor);
      if (pStop) {
        result.method = 'OpenStreetMap ikke-betjent stoppested';
        result.confidence = 'medium';
        result.primaryStreet = parsed.unservedStop;
        result.postcode = pStop.postcode || postcode;
        result.city = pStop.city || city || parsed.unservedStop;
        result.center = { lat: pStop.lat, lon: pStop.lon };
        result.labels = [pStop.label];
        return result;
      }
    }
  }

  // Strategy 6: Street center via Photon/Nominatim with postcode, municipality, city, region & multi-street triangulation!
  const streetTryOrder = [primaryStreet, ...(parsed.streetCandidates || [])].filter(Boolean);
  const seenStreetTry = new Set();
  for (const candStreet of streetTryOrder.slice(0, 4)) {
    const k = candStreet.toLowerCase();
    if (seenStreetTry.has(k)) continue;
    seenStreetTry.add(k);
    report(`Slår "${candStreet}" op i OpenStreetMap (krydstjekker med kommune/sideveje)...`);
    const sc = await lookupStreetDisambiguated(candStreet, parsed.streetCandidates, {
      postcode,
      city,
      municipality,
      muniAnchor,
      postcodeAnchor,
      cityAnchor,
      regionId,
      rawText,
    });
    if (sc) {
      // Check if any secondary road from the plan/OCR actually intersects primaryStreet nearby:
      // on long rural roads (3-15 km), Nominatim's road midpoint is often kilometers away from the closure,
      // while a crossing side-road shown on the map pins the exact junction!
      const mainRoadName = sc.name || candStreet;
      const mainLow = mainRoadName.toLowerCase();
      const detourSet = new Set((parsed.detourStreets || []).map((s) => s.toLowerCase()));
      const crossCands = (parsed.streetCandidates || [])
        .filter((s) => s && s.length >= 6 && STRICT_ROAD_SUFFIX_RE.test(s) && s.toLowerCase() !== mainLow && !detourSet.has(s.toLowerCase()))
        .slice(0, 6);
      const useCityOrigin =
        cityAnchor && distMetersSimple(sc, cityAnchor) > 700 && distMetersSimple(sc, cityAnchor) <= 15000;
      const crossOrigin = useCityOrigin ? cityAnchor : sc;
      const crossHits = [];
      for (const other of crossCands) {
        const j = await findOsmIntersection(mainRoadName, other, crossOrigin.lat, crossOrigin.lon, 7000, { skipOverpass: true });
        if (j) crossHits.push(j);
        if (crossHits.length >= 2) break;
      }
      if (crossHits.length >= 2) {
        const spanM = distMetersSimple(crossHits[0], crossHits[1]);
        if (spanM >= 40 && spanM <= 4500) {
          result.method = 'OpenStreetMap kort-tværveje';
          result.confidence = 'high';
          result.primaryStreet = mainRoadName;
          result.postcode = sc.postcode || postcode;
          result.city = sc.city || city;
          const routed = await routeRoadPolylineOsrm(crossHits[0], crossHits[1]);
          result.endpoints = routed
            ? routed.pts
            : [
                [crossHits[0].lat, crossHits[0].lon],
                [crossHits[1].lat, crossHits[1].lon],
              ];
          let roadMid = routed?.mid || {
            lat: Number(((crossHits[0].lat + crossHits[1].lat) / 2).toFixed(6)),
            lon: Number(((crossHits[0].lon + crossHits[1].lon) / 2).toFixed(6)),
          };
          if (!routed && spanM >= 150) {
            const snapLim = Math.min(1400, Math.round(spanM * 0.65));
            const snapMid = await snapCoordToNamedRoadOsm(roadMid, [mainRoadName], snapLim, { maxSnapM: snapLim });
            if (snapMid && snapMid.distFromCoordM <= Math.max(900, spanM * 0.5)) {
              roadMid = { lat: snapMid.lat, lon: snapMid.lon };
            }
          }
          result.center = roadMid;
          result.labels = [crossHits[0].label, crossHits[1].label];
          return result;
        }
      }
      if (crossHits.length >= 1) {
        const h = crossHits[0];
        result.method = 'OpenStreetMap kort-vejkryds';
        result.confidence = 'medium';
        result.primaryStreet = mainRoadName;
        result.postcode = sc.postcode || postcode;
        result.city = sc.city || city;
        result.center = { lat: h.lat, lon: h.lon };
        result.labels = [h.label];
        if (Array.isArray(h.crossSegment) && h.crossSegment.length >= 2) {
          result.endpoints = h.crossSegment;
        }
        return result;
      }

      // When a long rural road's OSM midpoint sits > 700 m away from the plan's explicitly named village/town
      // (e.g. "Døstrupvej" near Ravnkilde, "Skindbjergvej, Gammel Skørping"), snap the town anchor onto that road
      // if it actually passes close to the town; otherwise, when only the town was named in the filename/title,
      // stay anchored on the named town instead of dragging > 450 m out onto a peripheral rural road!
      if (useCityOrigin) {
        const hasExplicitStreet = Boolean(parsed.fileNameHints?.streets?.length || parsed.labeledStreets?.length);
        const snappedAtCity = await snapCoordToNamedRoadOsm(cityAnchor, [mainRoadName], 1400, { maxSnapM: 1200 });
        if (snappedAtCity && snappedAtCity.distFromCoordM <= (hasExplicitStreet ? 1200 : 450)) {
          result.method = 'OpenStreetMap vejopslag (by-anker vejsnap)';
          result.confidence = 'medium';
          result.primaryStreet = mainRoadName;
          result.postcode = sc.postcode || cityAnchor.postcode || postcode;
          result.city = cityAnchor.city || sc.city || city;
          result.center = { lat: snappedAtCity.lat, lon: snappedAtCity.lon };
          result.labels = [`${mainRoadName} (${city})`];
          if (Array.isArray(snappedAtCity.segment) && snappedAtCity.segment.length >= 2) {
            result.endpoints = snappedAtCity.segment;
          }
          return result;
        }
        if (!hasExplicitStreet && parsed.fileNameHints?.placeWords?.length) {
          result.method = 'OpenStreetMap by-anker (by i filnavn/titel)';
          result.confidence = 'medium';
          result.primaryStreet = mainRoadName;
          result.postcode = cityAnchor.postcode || sc.postcode || postcode;
          result.city = cityAnchor.city || city;
          result.center = { lat: cityAnchor.lat, lon: cityAnchor.lon };
          result.labels = [cityAnchor.label || city];
          return result;
        }
      }

      result.method =
        municipality || parsed.streetCandidates.length >= 2
          ? 'OpenStreetMap vejopslag (kommune/multi-vej match)'
          : 'OpenStreetMap vejopslag';
      result.confidence = 'medium';
      result.primaryStreet = mainRoadName;
      result.postcode = sc.postcode || postcode;
      result.city = sc.city || city;
      result.center = { lat: sc.lat, lon: sc.lon };
      result.labels = [sc.label];
      const snapped = await snapCoordToNamedRoadOsm(result.center, [mainRoadName], 220);
      if (snapped && snapped.distFromCoordM <= 120 && Array.isArray(snapped.segment) && snapped.segment.length >= 2) {
        result.endpoints = snapped.segment;
      }
      result.notes.push('Vejens område er fundet — brug "🎯 2-punkts overlay" eller træk i punkterne for at sætte den præcise spærringsstrækning.');
      return result;
    }
  }

  // Strategy 7: Postcode / city / municipality center fallback
  if (postcodeAnchor) {
    result.method = 'OpenStreetMap postnummer-centrum';
    result.confidence = 'low';
    result.postcode = postcodeAnchor.postcode || postcode;
    result.city = postcodeAnchor.city || city;
    result.center = { lat: postcodeAnchor.lat, lon: postcodeAnchor.lon };
    result.labels = [postcodeAnchor.label];
    result.notes.push('Kun postnummer blev genkendt — brug "🎯 2-punkts overlay" eller manuel tegning for at placere spærringen.');
    return result;
  }
  if (city) {
    const q = `${city} Danmark`;
    const hits = await photonSearchDk(q, 3, { regionId });
    const hit = hits[0] || (await nominatimSearchDk(q, 3, { regionId, bounded: regionId !== 'dk' }))[0];
    if (hit) {
      result.method = 'OpenStreetMap by/sted';
      result.confidence = 'low';
      result.postcode = hit.postcode || postcode;
      result.city = hit.city || city;
      result.center = { lat: hit.lat, lon: hit.lon };
      result.labels = [hit.label];
      result.notes.push('By/sted genkendt fra filnavn/tekst — brug "🎯 2-punkts overlay" eller manuel tegning for præcis strækning.');
      return result;
    }
  }
  if (muniAnchor) {
    result.method = 'OpenStreetMap kommune-centrum';
    result.confidence = 'low';
    result.center = { lat: muniAnchor.lat, lon: muniAnchor.lon };
    result.labels = [municipality];
    result.notes.push(`Kommune (${municipality}) fundet — brug "🎯 2-punkts overlay" eller søgefeltet for præcis placering.`);
    return result;
  }
  if (postcode || city) {
    const q = [postcode, city, 'Danmark'].filter(Boolean).join(' ');
    report(`Slår område "${postcode || city}" op i OpenStreetMap...`);
    const hits = await photonSearchDk(q, 3);
    const hit = hits[0] || (await nominatimSearchDk(q, 3))[0];
    if (hit) {
      result.method = 'OpenStreetMap postnummer/by';
      result.confidence = 'low';
      result.postcode = hit.postcode || postcode;
      result.city = hit.city || city;
      result.center = { lat: hit.lat, lon: hit.lon };
      result.labels = [hit.label];
      result.notes.push('Kun by/postnummer blev genkendt — brug "🎯 2-punkts overlay" eller manuel tegning for at placere spærringen.');
      return result;
    }
  }

  result.notes.push('Ingen kendt dansk adresse/vej fundet i teksten — brug søgefeltet eller 2-punkts kort-overlay.');
  return result;
}
