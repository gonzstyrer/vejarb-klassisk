import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  escapeHtml,
  getSafeRawPreviewMime,
  isSafePreviewDataUrl,
  utm32ToLatLon,
  extractCoordsFromText,
  extractMentionedDistanceMeters,
  extractMapScaleFromText,
  parseDanishClosureText,
  boostStreetsNearCvClosure,
  fixDanishOcrRoadTypos,
  matchPlaceNameInText,
  extractMapPlaceCandidates,
  snapCoordToNamedRoadOsm,
  findOsmIntersection,
  lookupHouseAddress,
  setGeoCacheHooks,
} from '../dk-parser.js';
import {
  extractGeoPdfFromBytes,
  geoPdfControlPairs,
  reconstructPdfTextRuns,
  applyWhiteAnchoredContrast,
  unrotateCropPointToPage,
  countInMapStreetLabels,
  extractOcrMapLabelsFromBlocks,
} from '../doc-extract.js';
import {
  latLonToMercator,
  mercatorToLatLon,
  computeHelmertTransform,
  computeHelmertLeastSquares,
  computeAffineTransform,
  planToLatLon,
  latLonToPlan,
  getPlanCornerLatLons,
  selectBestAutoTransform,
  nudgeOverlayTransform,
  projectClosureThroughTransform,
  buildO45SpanningEdges,
  estimatePlanMercatorWidth,
  matchPlanImageToBasemap,
} from '../geo-overlay.js';
import {
  rgbToHsv,
  isClosureRedRgb,
  isDetourYellowRgb,
  detectClosureFeaturesFromImageData,
  matchGrayTemplate,
} from '../cv-detect.js';
import {
  polyLengthM,
  hasSelfRetracingSpike,
  trimOsrmRouteToPreferredRoad,
  getDefaultCheckDates,
} from '../shared-routes.js';
import {
  getCorrectionStorageNames,
  sanitizeAttachmentZipName,
  buildZipBytes,
} from '../shared-zip.js';
import { createVejarbKlassiskServer } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

console.log('\n=== 1. Sikkerhed, nul-AI-garanti & server.js ===');
const server = createVejarbKlassiskServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  for (const blocked of ['/.env', '/server.js', '/package.json', '/.git/HEAD', '/..%2fpackage.json']) {
    await test(`blokerer ${blocked} med HTTP 404`, async () => {
      const r = await fetch(`${baseUrl}${blocked}`);
      assert.equal(r.status, 404);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    });
  }

  for (const allowed of ['/', '/index.html', '/styles.css', '/app.js', '/dk-parser.js', '/doc-extract.js', '/geo-overlay.js', '/cv-detect.js', '/shared-routes.js', '/shared-zip.js']) {
    await test(`tillader ${allowed} med HTTP 200 + sikkerhedsheadere`, async () => {
      const r = await fetch(`${baseUrl}${allowed}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    });
  }

  await test('returnerer HTTP 400 ved ugyldig Host-header uden at stoppe serveren', async () => {
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('GET / HTTP/1.1\r\nHost: bad host!@#\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      sock.on('data', (c) => (data += c.toString('utf8')));
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.ok(rawResp.startsWith('HTTP/1.1 400'), `Forventede HTTP 400, fik: ${rawResp.slice(0, 60)}`);
    const health = await fetch(`${baseUrl}/`);
    assert.equal(health.status, 200);
  });

  await test('projektet er 100 % frit for AI / LLM API-kald og nøgler', () => {
    const files = ['index.html', 'app.js', 'server.js', 'dk-parser.js', 'doc-extract.js', 'geo-overlay.js', 'cv-detect.js'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(!/generativelanguage\.googleapis\.com/i.test(src), `${f} må ikke kalde Gemini API`);
      assert.ok(!/GEMINI_API_KEY|OPENAI_API_KEY/i.test(src), `${f} må ikke have AI API-nøgler`);
      assert.ok(!/api\.dataforsyningen\.dk\/(?:vejnavne|adgangsadresser|autocomplete|postnumre)/i.test(src), `${f} må ikke kalde lukkede DAWA-endpoints (401)`);
    }
  });
} finally {
  await new Promise((resolve) => server.close(resolve));
}

console.log('\n=== 2. Dansk regelparser & koordinater (dk-parser.js) ===');

await test('escapeHtml og sikker filtype-validering blokerer SVG/HTML', () => {
  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  assert.equal(getSafeRawPreviewMime('application/pdf', 'plan.pdf'), 'application/pdf');
  assert.equal(getSafeRawPreviewMime('image/svg+xml', 'xss.svg'), null);
  assert.equal(getSafeRawPreviewMime('text/html', 'index.html'), null);
  assert.equal(isSafePreviewDataUrl('data:image/jpeg;base64,/9j/4AAQ'), true);
  assert.equal(isSafePreviewDataUrl('data:text/html;base64,PHNjcmlwdD4='), false);
});

await test('UTM32N (EPSG:25832) og WGS84 koordinatudtræk regner præcist i Danmark', () => {
  // Aalborg centrum ~ 57.0488°N, 9.9217°E -> UTM32N ~ E 555920, N 6323050
  const pt = utm32ToLatLon(555920, 6323050);
  assert.ok(pt && Math.abs(pt.lat - 57.0488) < 0.01 && Math.abs(pt.lon - 9.9217) < 0.01, `Uventet UTM->WGS84: ${JSON.stringify(pt)}`);
  const wgs = extractCoordsFromText('Koordinat: 56,82914, 9,41235');
  assert.ok(wgs && Math.abs(wgs.lat - 56.82914) < 1e-5 && Math.abs(wgs.lon - 9.41235) < 1e-5);
  const utm = extractCoordsFromText('Projektpunkt E: 555920, N: 6323050');
  assert.ok(utm && utm.source === 'UTM32N' && Math.abs(utm.lat - 57.0488) < 0.01);
});

await test('parseDanishClosureText håndterer husnumre, mellem-tværveje, omkørsel og entreprenørstøj', () => {
  const p1 = parseDanishClosureText('Bredgade mellem nr. 10 og 24, 9610 Nørager spærret pga. fjernvarme.');
  assert.equal(p1.postcode, '9610');
  assert.equal(p1.primaryStreet, 'Bredgade');
  assert.deepEqual(p1.houseNumberRange, { street: 'Bredgade', from: '10', to: '24' });

  const p2 = parseDanishClosureText(
    'Gislumvej er spærret mellem Svoldrupvej og Herredsvej i 9600 Aars (ca. 1,3 km).\nOmkørsel via Risgårdvej og Nyrupvej.\nUdført af: Saferoad A/S, Industrivej 12, 7000 Fredericia'
  );
  assert.equal(p2.postcode, '9600');
  assert.equal(p2.primaryStreet, 'Gislumvej');
  assert.deepEqual(p2.betweenStreets, { mainStreet: 'Gislumvej', fromStreet: 'Svoldrupvej', toStreet: 'Herredsvej' });
  assert.ok(p2.detourStreets.includes('Risgårdvej'), 'Risgårdvej skal genkendes som omkørsel');
  assert.equal(p2.distanceMeters, 1300);

  const p3 = parseDanishClosureText('Afmærkning i krydset Kirkegade / Egevej, 9460 Brovst');
  assert.equal(p3.postcode, '9460');
  assert.ok(p3.junctions.length >= 1 && p3.junctions[0][0] === 'Kirkegade' && p3.junctions[0][1] === 'Egevej');

  const p4 = parseDanishClosureText('Spærret fra 19.10.2026', 'Skilteplan_Gislumvej_9600.pdf');
  assert.equal(p4.primaryStreet, 'Gislumvej');
  assert.equal(p4.postcode, '9600');
  const pYear = parseDanishClosureText('Afmærkningsplan\nOmkørsel -Thylandsvej\nUge 41-42 2026\nRefsvej Byvangen');
  assert.equal(pYear.postcode, '', 'Årstallet 2026 må aldrig fejlfortolkes som postnummer');
  assert.equal(pYear.primaryStreet, 'Thylandsvej');
  const pMuni = parseDanishClosureText('MORSØ KOMMUNE\n4910 HOVEDVEJ\nOmkørselsplan\nVildsundvej\nPræstbrovej\nLyngbro\n1:7500');
  assert.equal(pMuni.municipality, 'Morsø Kommune', 'Skal udtrække kommune også i STORE BOGSTAVER');
  assert.equal(pMuni.postcode, '', 'Kommunalt vejnummer "4910 HOVEDVEJ" må ikke fejlfortolkes som postnummer');
  assert.ok(pMuni.streetCandidates.includes('Lyngbro') && pMuni.streetCandidates.includes('Vildsundvej'));
  const pCadJunc = parseDanishClosureText('MORSØ KOMMUNE\nLyngbro Vildsundvej/ Krydsetved delvist spærret');
  assert.ok(
    pCadJunc.junctions.some(([a, b]) => (a === 'Lyngbro' && b === 'Vildsundvej') || (a === 'Vildsundvej' && b === 'Lyngbro')),
    'Skal fange skrå CAD-krydstekst som "Lyngbro Vildsundvej/"'
  );
  const pDkChars = parseDanishClosureText('Spærring på Ørebrovej og Østergade, 9690 Fjerritslev © GeoDanmark');
  assert.ok(pDkChars.streetCandidates.includes('Ørebrovej') && pDkChars.streetCandidates.includes('Østergade'), 'Danske vejnavne med Æ/Ø/Å må ikke få klippet forbogstavet');
  assert.ok(!pDkChars.streetCandidates.includes('GeoDanmark'), 'Copyright-ord som GeoDanmark må ikke genkendes som vejnavn');
  const pScale = parseDanishClosureText('1 : 5000\nRandersvej, Sønder Ringvej og Håndværkerparken er spærret', 'randersvej.pdf');
  assert.equal(pScale.postcode, '', 'Målestok "1 : 5000" må aldrig tolkes som postnummer 5000');
  assert.equal(pScale.primaryStreet, 'Randersvej', 'Små bogstaver i filnavn (randersvej.pdf) skal genkendes');
  const pPhone = parseDanishClosureText('Skilteplan for Stjernevænget Thisted\nTlf. 9776 2206\nTlf.: 4042 2206', 'Skilteplan_Stjernevaenget_Grandalsvej.pdf');
  assert.equal(pPhone.postcode, '', '8-cifret telefonnummer (4042 2206) må aldrig tolkes som postnummer');
  const pPermit = parseDanishClosureText('Mariagerfjord Kommune\nPark og Trafik\nØstergade 22, 9510 Arden\nTlf: 97 11 36 43', 'Tilladelse,_Storegade,_Hadsund.pdf');
  assert.equal(pPermit.primaryStreet, 'Storegade', 'Filnavnets vej (Storegade) skal slå kommunens brevhoved');
  assert.equal(pPermit.city, 'Hadsund', 'Filnavnets by (Hadsund) skal overtrumfe rådhusets brevhoved-by');
  assert.equal(pPermit.postcode, '', 'Rådhusets modstridende brevhoved-postnummer (9510 Arden) skal kasseres');
  assert.equal(extractMentionedDistanceMeters('Rute 181, 7752 Snedsted, 19.10.2026'), 0);
  assert.equal(fixDanishOcrRoadTypos('Svoldrupve; og JORDMODERVE; ved Riseve)'), 'Svoldrupvej og JORDMODERVEJ ved Risevej');
  assert.ok(matchPlaceNameInText('Vester Hornum', 'risevej vester hornu ebjergvej') >= 5, 'Skal matche bynavn beskåret ved kortkant');
  assert.ok(matchPlaceNameInText('Fjerritslev', 'fjerritsle', ['fjerritsle']) >= 4, 'Skal matche 1-tegns OCR/kant-afkortning');
  assert.equal(matchPlaceNameInText('Rebild Kommune', 'risevej vester hornu'), 0);
  const pMulti = parseDanishClosureText('Nørregade\nJohs. Nielsens Vej\nDr. Ingrids Vej\nSøvej');
  assert.ok(pMulti.streetCandidates.includes('Johs. Nielsens Vej') && pMulti.streetCandidates.includes('Dr. Ingrids Vej'), 'Skal fange danske flerords-personvejnavne');
  assert.equal(parseDanishClosureText('Idrætsvej 1072 fejl').postcode, '', 'Nøgent 1000-1799 OCR-tal uden København må ikke tolkes som postnummer');
  assert.equal(parseDanishClosureText('Bredgade, 1072 København K').postcode, '1072', 'Ægte københavnsk postnummer med bynavn skal bevares');
  const mapPlaces = extractMapPlaceCandidates('Papirformat: A4\ndum Hemdrup Skarp Salling Lolho', 'Lundbyvej');
  assert.ok(mapPlaces.includes('Skarp Salling') && mapPlaces.includes('Hemdrup'), 'Skal udtrække landsbynavne fra kort-OCR');
  const pHobro = parseDanishClosureText(
    'Emne: Omkørsel Sønder Alle, 9500 Hobro pga. gravearbejder.\nArbejdet foregår i området omkring Sønder Alle, Onsildgade og Skolegade i Hobro.\nNy vej etableres ikke.',
    'trafikudmelding_07.04.26.pdf'
  );
  assert.equal(pHobro.primaryStreet, 'Sønder Alle', 'To-ords retningsvej (Sønder Alle) skal genkendes og slå bynavnet Hobro');
  assert.equal(pHobro.postcode, '9500');
  assert.equal(pHobro.city, 'Hobro');
  assert.ok(!pHobro.streetCandidates.includes('Ny vej'), 'Prosa som "Ny vej" med lille v må ikke genkendes som vejnavn');
  const pAabybro = parseDanishClosureText('Spærring ved Østergade', 'Skilteplan_Aabybro_Østergade.pdf');
  assert.equal(pAabybro.primaryStreet, 'Østergade', 'Byen Aabybro i filnavn må ikke overskygge vejnavnet Østergade');
  assert.equal(pAabybro.city, 'Aabybro', 'Byen Aabybro i filnavn skal registreres som by');
  const pStoreTorv = parseDanishClosureText('Nørregade\nSøvej', 'Afmærkning_Store_Torv_mellem_Torvet_1_og_Store_Torv_2.pdf');
  assert.equal(pStoreTorv.primaryStreet, 'Store Torv');
  assert.equal(pStoreTorv.city, '', 'Enkeltord fra flersproget/flerords-vejnavn som "Store" må ikke lække ind som bynavn');
  const pSdr = parseDanishClosureText('Randersvej/SDR.Ringvej 100 m100 m #1 1 : 5000\nRandersvej, Sønder Ringvej er spærret', 'randersvej.pdf');
  assert.equal(pSdr.singleHouseNumber, null, 'Målestokstekst "100 m100 m" må ikke fejlfortolkes som husnummer 100');
  assert.ok(
    pSdr.junctions.some(([a, b]) => a === 'Randersvej' && /Sdr\. Ringvej/i.test(b)),
    'Skal fange kryds med forkortelse uden mellemrum som "Randersvej/SDR.Ringvej"'
  );
  const pUnlabelled = parseDanishClosureText('Stenbjergvej\nLiljevej', 'Oversigt.pdf');
  const pBoosted = boostStreetsNearCvClosure(
    pUnlabelled,
    [
      { text: 'Stenbjergvej', nx: 0.69, ny: 0.56 },
      { text: 'Liljevej', nx: 0.21, ny: 0.49 },
    ],
    { redSegments: [{ points: [[0.20, 0.45], [0.26, 0.52]] }] }
  );
  assert.equal(pBoosted.primaryStreet, 'Liljevej', 'Vejnavn lige ved den røde spærring skal løftes frem på unavngivne kort');

  // Runde 2026-12-31: punktum-løse retningsforkortelser, 1-ords genitivveje, ikke-suffiks-veje med nr., UUID-rensning, by-hints og busomkørsler
  const pNdr = parseDanishClosureText('Vejnavn: Vebbestrup, Ndr Truevej\nNdr Truevej 3-23 spærret', 'Ndr_Truevej_pdf_afspaerring.pdf');
  assert.equal(pNdr.primaryStreet, 'Ndr Truevej', 'Punktum-løs retningsforkortelse "Ndr Truevej" må ikke klippes til "Truevej"');
  assert.equal(pNdr.city, 'Vebbestrup', 'Skal udtrække bynavn fra "Vejnavn: <By>, <Vej>"');
  assert.deepEqual(pNdr.houseNumberRange, { street: 'Ndr Truevej', from: '3', to: '23' });

  const pGen = parseDanishClosureText('Krydsning af Nordens Alle ved nr. 65 langs Agdrupvej.', 'Oversigtsplan_-_Nordens_Alle.pdf');
  assert.equal(pGen.primaryStreet, 'Nordens Alle', '1-ords genitivvej som "Nordens Alle" skal genkendes i filnavn og tekst');
  assert.equal(pGen.city, '', 'Dokumentord som "Oversigtsplan" må ikke blive bynavn');
  assert.deepEqual(pGen.singleHouseNumber, { street: 'Nordens Alle', number: '65' });

  const pUuid = parseDanishClosureText(
    'Omkørsel Høje Støvring 100 m100 m #1 1 : 5000\nDer opsættes en midlertidig busholdeplads på Høje Støvring ud for nr. 3.',
    '1cc4d760-7bab-4abb-9be3-3d356be428f2.pdf'
  );
  assert.equal(pUuid.city, '', 'UUID-filnavn må aldrig lække hex-stykker som bynavn');
  assert.equal(pUuid.betweenPlaces, null, 'Sammensat stednavn som "Høje Støvring" må ikke splittes til to byer');
  assert.deepEqual(pUuid.singleHouseNumber, { street: 'Høje Støvring', number: '3' });

  const pTown = parseDanishClosureText('Skindbjergvej, Gammel Skørping\nMålforhold 1:20000', 'Skilteplan_Skindbjergvej.pdf');
  assert.equal(pTown.primaryStreet, 'Skindbjergvej');
  assert.equal(pTown.city, 'Gammel Skørping', 'Skal udtrække 2-ords bynavn efter "<Vej>, <By>"');

  const pAuthor = parseDanishClosureText(
    'Midlertidig skilteplan for Hylholtvej, Dronninglund\nUdskrevet af: Mikkel Rosenlund Brogaard\nesvej / psbæknoltvej',
    'Midlertidig_skilteplan_for_Hylholtvej_-_Dronninglund.pdf'
  );
  assert.equal(pAuthor.city, 'Dronninglund', '"Midlertidig" må ikke blive bynavn; Dronninglund skal vælges');
  assert.ok(!pAuthor.streetCandidates.includes('Rosenlund'), '"Udskrevet af:"-forfatterlinje må ikke give falske vejnavne');
  assert.equal(pAuthor.junctions.length, 0, 'Små-bogstavs OCR-fragmenter må ikke oprettes som vejkryds');

  const pBus = parseDanishClosureText(
    'Omkørsel: Oue Vive 200 m200 m #1 1 : 15000\nRute 958X betjener ikke følgende stoppesteder:\nBarsbøl. Bussen kører ad Hedegårdsvej, Vråvej og 30. september\nRostrupvej. Vi beklager ulejligheden.',
    'oue.pdf'
  );
  assert.deepEqual(pBus.betweenPlaces, ['Oue', 'Vive']);
  assert.equal(pBus.unservedStop, 'Barsbøl');
  assert.ok(pBus.detourStreets.includes('Hedegårdsvej') && pBus.detourStreets.includes('Vråvej') && pBus.detourStreets.includes('Rostrupvej'));
  assert.equal(pBus.primaryStreet, '', 'Når alle veje i teksten er omkørselsveje, må omkørselsvejen ikke sættes som spærret primærvej');

  const pVals = parseDanishClosureText(
    'Omkørsel Valsgaard-Hobro 500 m500 m #1 1 : 25000\n1.10 til og med 6.10 Omkørsel mellem kl. 7.00 og 16.00',
    'Omkoersel_Valsgaard-Oester_Doense.pdf'
  );
  assert.deepEqual(pVals.betweenPlaces, ['Valsgaard', 'Hobro']);
  assert.equal(pVals.singleHouseNumber, null, 'Dato (1.10) og målestok (#1) må aldrig fejlfortolkes som husnummer');
  assert.ok(!pVals.streetCandidates.includes('Valsgaard-Hobro'), 'Bindestreget by-til-by-strækning som Valsgaard-Hobro er ikke et vejnavn');
});

await test('snapCoordToNamedRoadOsm projekterer kortcentrum ind på nærmeste vejlinje via GeoJSON', async () => {
  const mockStore = new Map();
  const coord = { lat: 56.72294, lon: 10.1279 };
  const fakeRoad = [
    {
      name: 'Jernbanegade',
      address: { road: 'Jernbanegade' },
      geojson: {
        type: 'LineString',
        coordinates: [
          [10.1255, 56.7215],
          [10.1268, 56.7222],
          [10.1282, 56.7228],
        ],
      },
    },
  ];
  setGeoCacheHooks({
    get: (k) => (k.includes('polygon_geojson=1') && k.includes('Jernbanegade') ? fakeRoad : mockStore.get(k)),
    set: (k, v) => mockStore.set(k, v),
  });
  try {
    const snapped = await snapCoordToNamedRoadOsm(coord, ['Jernbanegade'], 450);
    assert.ok(snapped, 'Skal finde nærmeste punkt på vejens LineString');
    assert.equal(snapped.roadName, 'Jernbanegade');
    assert.ok(snapped.distFromCoordM <= 100, `Forventede snap-afstand <= 100 m, fik ${snapped.distFromCoordM}`);
    assert.ok(Array.isArray(snapped.segment) && snapped.segment.length >= 2, 'Skal bygge et vej-følgende linjesegment');
  } finally {
    setGeoCacheHooks(null);
  }
});

await test('findOsmIntersection finder eksakt vejkryds fra to Nominatim GeoJSON-vejlinjer', async () => {
  const mockStore = new Map();
  const roadA = [
    {
      name: 'Lyngbro',
      address: { road: 'Lyngbro' },
      geojson: {
        type: 'LineString',
        coordinates: [
          [8.7700, 56.8350],
          [8.7760, 56.8350],
        ],
      },
    },
  ];
  const roadB = [
    {
      name: 'Vildsundvej',
      address: { road: 'Vildsundvej' },
      geojson: {
        type: 'LineString',
        coordinates: [
          [8.7730, 56.8320],
          [8.7730, 56.8380],
        ],
      },
    },
  ];
  setGeoCacheHooks({
    get: (k) => {
      if (k.includes('polygon_geojson=1') && k.includes('Lyngbro')) return roadA;
      if (k.includes('polygon_geojson=1') && k.includes('Vildsundvej')) return roadB;
      return mockStore.get(k);
    },
    set: (k, v) => mockStore.set(k, v),
  });
  try {
    const j = await findOsmIntersection('Lyngbro', 'Vildsundvej', 56.835, 8.773, 4000);
    assert.ok(j, 'Skal finde krydset mellem de to GeoJSON-linjer');
    assert.ok(Math.abs(j.lat - 56.835) < 1e-4 && Math.abs(j.lon - 8.773) < 1e-4, `Uventet krydspunkt: ${JSON.stringify(j)}`);
    assert.ok(Array.isArray(j.crossSegment) && j.crossSegment.length >= 2, 'Skal bygge et auto-segment gennem krydset');
  } finally {
    setGeoCacheHooks(null);
  }
});

console.log('\n=== 3. 2-punkts Helmert-kalibrering & GeoPDF (geo-overlay.js + doc-extract.js) ===');

await test('computeHelmertTransform håndterer 0°, 90° og 37° rotation med < 1 m fejl', () => {
  // Ground truth: center around 56.95, 9.60, 1000 m x 1000 m square
  const centerM = latLonToMercator(56.95, 9.60);
  const gA = mercatorToLatLon(centerM.x - 400, centerM.y + 300); // NW
  const gB = mercatorToLatLon(centerM.x + 400, centerM.y - 300); // SE
  const gMid = mercatorToLatLon(centerM.x, centerM.y);

  // Case 1: Unrotated plan (0°)
  const tf0 = computeHelmertTransform({ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.8 }, gA, gB);
  assert.ok(tf0 && (tf0.rotationDeg < 0.2 || tf0.rotationDeg > 359.8), `Forventede ~0°, fik ${tf0?.rotationDeg}`);
  const mid0 = planToLatLon(tf0, 0.5, 0.5);
  assert.ok(Math.abs(mid0.lat - gMid.lat) < 0.00005 && Math.abs(mid0.lon - gMid.lon) < 0.00005);
  const back0 = latLonToPlan(tf0, gA.lat, gA.lon);
  assert.ok(Math.abs(back0.x - 0.1) < 1e-4 && Math.abs(back0.y - 0.2) < 1e-4);

  // Case 2: Plan rotated 90° clockwise relative to north
  // In Mercator Y-down: (X,Y)_A = (-400, -300), (X,Y)_B = (+400, +300)
  // For +90° transform (a=0, b=S): X = -S*y, Y = +S*x -> so p1=(0.2, 0.9) maps to NW and p2=(0.8, 0.1) maps to SE!
  const tf90 = computeHelmertTransform({ x: 0.2, y: 0.9 }, { x: 0.8, y: 0.1 }, gA, gB);
  assert.ok(tf90 && Math.abs(tf90.rotationDeg - 90) < 0.5, `Forventede ~90°, fik ${tf90?.rotationDeg}`);
  const mid90 = planToLatLon(tf90, 0.5, 0.5);
  assert.ok(Math.abs(mid90.lat - gMid.lat) < 0.00005 && Math.abs(mid90.lon - gMid.lon) < 0.00005);

  // Case 3: Corners exist and coincident points are rejected
  const corners = getPlanCornerLatLons(tf90, 1, 1);
  assert.ok(corners?.topLeft && corners?.bottomRight);
  assert.equal(computeHelmertTransform({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }, gA, gB), null);

  // Case 4: selectBestAutoTransform verifies consistent 3rd point and rejects inconsistent garbage
  const gC = mercatorToLatLon(centerM.x, centerM.y);
  const autoGood = selectBestAutoTransform([
    { text: 'By A', planPt: { x: 0.1, y: 0.2 }, geoPt: gA, isPlace: true },
    { text: 'By B', planPt: { x: 0.9, y: 0.8 }, geoPt: gB, isPlace: true },
    { text: 'By C', planPt: { x: 0.5, y: 0.5 }, geoPt: gC, isPlace: true },
  ]);
  assert.ok(autoGood && autoGood.verifiedInliers >= 1, 'Skal bekræfte konsistent 3-punkts auto-georeferering');
  const autoBad = selectBestAutoTransform([
    { text: 'By A', planPt: { x: 0.1, y: 0.2 }, geoPt: gA, isPlace: true },
    { text: 'By B', planPt: { x: 0.9, y: 0.8 }, geoPt: gB, isPlace: true },
    { text: 'Forkert', planPt: { x: 0.5, y: 0.5 }, geoPt: { lat: 55.67, lon: 12.56 }, isPlace: true },
  ]);
  assert.equal(autoBad, null, 'Inkonsekvent 3. kontrolpunkt skal afvises');
  const proj = projectClosureThroughTransform(tf0, {
    redSegments: [{ points: [[0.4, 0.45], [0.6, 0.55]], pixelCount: 250 }],
  });
  assert.ok(proj && proj.center && proj.segments.length === 1, 'Skal projektere CV-rød spærring gennem Helmert-transform til GPS');
  assert.ok(Math.abs(proj.center.lat - gMid.lat) < 0.001 && Math.abs(proj.center.lon - gMid.lon) < 0.001);
  // Tiny HSV red sign icon (< 4.5% of page) must yield to 2+ genuine O45 barriers
  const projO45 = projectClosureThroughTransform(tf0, {
    redSegments: [{ points: [[0.74, 0.80], [0.75, 0.82]], pixelCount: 80 }],
    o45Candidates: [
      { nx: 0.48, ny: 0.50 },
      { nx: 0.52, ny: 0.50 },
    ],
  });
  assert.ok(projO45 && projO45.source === 'o45-barriers', '2+ O45-bomme skal slå små røde skilte-trekanter (< 4,5 % af siden)');
  assert.ok(Math.abs(projO45.center.lat - gMid.lat) < 0.001 && Math.abs(projO45.center.lon - gMid.lon) < 0.001);
  const lsTf = computeHelmertLeastSquares([
    { planPt: { x: 0.1, y: 0.2 }, geoPt: gA },
    { planPt: { x: 0.9, y: 0.8 }, geoPt: gB },
    { planPt: { x: 0.5, y: 0.5 }, geoPt: gC },
  ]);
  const lsMid = planToLatLon(lsTf, 0.5, 0.5);
  assert.ok(lsMid && Math.abs(lsMid.lat - gMid.lat) < 0.0001 && Math.abs(lsMid.lon - gMid.lon) < 0.0001, 'Mindste-kvadraters Helmert-fit skal ramme centrum præcist');
  // Case 5: Affine transform on non-square landscape GeoPDF (aspect ~ 1.8:1) preserves exact corners & midpoint
  const gNW = mercatorToLatLon(centerM.x - 900, centerM.y + 500);
  const gNE = mercatorToLatLon(centerM.x + 900, centerM.y + 500);
  const gSE = mercatorToLatLon(centerM.x + 900, centerM.y - 500);
  const gSW = mercatorToLatLon(centerM.x - 900, centerM.y - 500);
  const affTf = computeAffineTransform([
    { planPt: { x: 0, y: 0 }, geoPt: gNW },
    { planPt: { x: 1, y: 0 }, geoPt: gNE },
    { planPt: { x: 1, y: 1 }, geoPt: gSE },
    { planPt: { x: 0, y: 1 }, geoPt: gSW },
  ]);
  const affMid = planToLatLon(affTf, 0.5, 0.5);
  assert.ok(affMid && Math.abs(affMid.lat - gMid.lat) < 1e-4 && Math.abs(affMid.lon - gMid.lon) < 1e-4, 'Affin GeoPDF-transform på bredformat skal ramme eksakt centrum');
});

await test('reconstructPdfTextRuns samler roterede CAD-enkeltbogstaver til hele danske vejnavne', () => {
  const cos = Math.cos((-34.5 * Math.PI) / 180);
  const sin = Math.sin((-34.5 * Math.PI) / 180);
  const makeGlyph = (str, x, y, w, sx = 18) => ({
    str,
    width: w,
    height: 12,
    transform: [sx * cos, sx * sin, -12 * sin, 12 * cos, x, y],
  });
  const items = [
    makeGlyph('V', 100, 200, 7, 15),
    makeGlyph('il', 106, 196, 9, 44),
    makeGlyph('d', 114, 191, 7, 18),
    makeGlyph('s', 120, 187, 6, 18),
    makeGlyph('und', 125, 183, 18, 18),
    makeGlyph('v', 141, 172, 6, 18),
    makeGlyph('e', 146, 169, 6, 18),
    makeGlyph('j', 151, 165, 4, 44),
  ];
  const vp = { width: 1000, height: 800, convertToViewportPoint: (x, y) => [x, 800 - y] };
  const runs = reconstructPdfTextRuns(items, vp);
  assert.ok(runs.some((r) => r.str === 'Vildsundvej'), `Forventede samlet "Vildsundvej", fik: ${JSON.stringify(runs.map((r) => r.str))}`);
  // White-anchored contrast darkens light-gray street labels (160) while keeping white road background (240) pure white
  const img = { data: new Uint8ClampedArray([160, 160, 160, 255, 240, 240, 240, 255]) };
  applyWhiteAnchoredContrast(img);
  assert.ok(img.data[0] < 60, `Lysegrå vejtekst (160) skal gøres mørk (< 60), fik ${img.data[0]}`);
  assert.equal(img.data[4], 255, 'Hvid kortbaggrund (240) skal forblive hvid (255)');
  // Inverse rotation of rotated OCR center-crop maps center back to crop center
  const back = unrotateCropPointToPage(500, 500, { diag: 1000, sc: 0.75, deg: -22, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, pageW: 2000, pageH: 2000 });
  assert.ok(Math.abs(back.nx - 0.5) < 1e-4 && Math.abs(back.ny - 0.5) < 1e-4);
  // countInMapStreetLabels ignores bottom-right title-block labels & weak-suffix towns
  assert.equal(
    countInMapStreetLabels([
      { text: 'Asbækholtvej', nx: 0.24, ny: 0.17 },
      { text: 'Hylholtvej', nx: 0.67, ny: 0.84 },
      { text: 'Dronninglund', nx: 0.72, ny: 0.89 },
    ]),
    1,
    'Titelblok-labels i nederste højre hjørne må ikke tælle med som kort-vejnavne'
  );
  // +90° rotated tile OCR maps vertical road-label bbox back to original full-page (nx, ny)
  const rotLabels = extractOcrMapLabelsFromBlocks(
    [{ paragraphs: [{ lines: [{ text: 'Ulvebakkevej', bbox: { x0: 100, x1: 300, y0: 400, y1: 600 } }] }] }],
    { x: 0.46, y: 0.47, w: 0.5, h: 0.45 },
    1000,
    1000,
    { rotate90: true }
  );
  assert.equal(rotLabels.length, 1);
  assert.equal(rotLabels[0].text, 'Ulvebakkevej');
  assert.ok(Math.abs(rotLabels[0].nx - (0.46 + 0.5 * 0.5)) < 1e-4 && Math.abs(rotLabels[0].ny - (0.47 + 0.8 * 0.45)) < 1e-4);
  // 0° horizontal tiles also extract clean village/hamlet map labels (e.g. "Gerding Huse", "E=Fræer" -> "Fræer")
  const placeLabels = extractOcrMapLabelsFromBlocks(
    [
      {
        paragraphs: [
          {
            lines: [
              { text: 'Gerding Huse', bbox: { x0: 400, x1: 600, y0: 100, y1: 140 } },
              { text: 'E=Fræer', bbox: { x0: 100, x1: 240, y0: 500, y1: 540 } },
            ],
          },
        ],
      },
    ],
    { x: 0.46, y: 0.06, w: 0.5, h: 0.45 },
    1000,
    1000
  );
  assert.ok(
    placeLabels.some((l) => l.text === 'Gerding Huse' && l.isPlaceHint) &&
      placeLabels.some((l) => l.text === 'Fræer' && l.isPlaceHint),
    `Skal udtrække landsbynavne som Gerding Huse og Fræer fra 0°-fliser, fik: ${JSON.stringify(placeLabels)}`
  );
  assert.equal(countInMapStreetLabels(placeLabels), 0, 'Landsby-hints må ikke tælle som vejnavne i Pass 4-tærsklen');
});

await test('extractGeoPdfFromBytes genkender ISO 32000-2 GeoPDF /GPTS og afviser almindelig PDF', () => {
  const fakeGeoPdf = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Viewport /BBox [0 0 1000 500] /Measure << /Type /Measure /Subtype /GEO /GPTS [57.04 9.91 57.04 9.93 57.06 9.93 57.06 9.91] /LPTS [0 0 1 0 1 1 0 1] >> >>\nendobj\n%%EOF',
    'latin1'
  );
  const geo = extractGeoPdfFromBytes(fakeGeoPdf.buffer.slice(fakeGeoPdf.byteOffset, fakeGeoPdf.byteOffset + fakeGeoPdf.byteLength));
  assert.ok(geo?.isGeoPdf && geo.corners.length === 4);
  assert.ok(Math.abs(geo.center.lat - 57.05) < 0.001 && Math.abs(geo.center.lon - 9.92) < 0.001);
  const pairs = geoPdfControlPairs(geo, [0, 0, 1000, 500]);
  assert.equal(pairs.length, 4);
  assert.equal(pairs[0].planPt.y, 1, 'PDF LPTS y=0 (bund) skal vendes til canvas ny=1 (bund)');
  assert.equal(pairs[2].planPt.y, 0, 'PDF LPTS y=1 (top) skal vendes til canvas ny=0 (top)');

  const plainPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF', 'latin1');
  assert.equal(extractGeoPdfFromBytes(plainPdf.buffer.slice(plainPdf.byteOffset, plainPdf.byteOffset + plainPdf.byteLength)), null);
});

console.log('\n=== 4. Klassisk billed- & skabelondetektion (cv-detect.js) ===');

await test('HSV-farvefiltre skelner spærringsrød fra omkørselsgul og grå baggrund', () => {
  assert.equal(isClosureRedRgb(220, 25, 25), true);
  assert.equal(isClosureRedRgb(240, 215, 30), false);
  assert.equal(isDetourYellowRgb(245, 210, 20), true);
  assert.equal(isClosureRedRgb(120, 120, 120), false);
  assert.ok(rgbToHsv(255, 0, 0).s === 1);
});

await test('detectClosureFeaturesFromImageData finder rød spærringslinje og O45-striber uden gul omkørsel', () => {
  const width = 300;
  const height = 200;
  const data = new Uint8ClampedArray(width * height * 4);
  // Fill light gray map background
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 240;
    data[i * 4 + 1] = 240;
    data[i * 4 + 2] = 235;
    data[i * 4 + 3] = 255;
  }
  const setPx = (x, y, r, g, b) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const o = (y * width + x) * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
  };
  // Draw diagonal red closure line (thickness 4 px) from (40, 40) to (180, 140)
  for (let t = 0; t <= 140; t++) {
    const x = 40 + t;
    const y = Math.round(40 + (t * 100) / 140);
    for (let dy = -2; dy <= 2; dy++) setPx(x, y + dy, 225, 20, 20);
  }
  // Draw yellow detour sign with black border (O41 arrow plaque) near (120, 170)
  for (let x = 100; x <= 145; x++) {
    for (let y = 162; y <= 178; y++) {
      const isBorder = x <= 102 || x >= 143 || y <= 164 || y >= 176;
      if (isBorder) setPx(x, y, 20, 20, 20);
      else setPx(x, y, 250, 225, 25);
    }
  }
  // Draw an O45 barrier cluster (4 compact red/white alternating stripes near (240, 60))
  for (let stripe = 0; stripe < 4; stripe++) {
    const sx = 228 + stripe * 8;
    for (let dx = 0; dx < 4; dx++) {
      for (let dy = 0; dy < 10; dy++) {
        setPx(sx + dx, 55 + dy, 230, 20, 20);
        setPx(sx + dx + 4, 55 + dy, 255, 255, 255);
      }
    }
  }

  const res = detectClosureFeaturesFromImageData({ width, height, data });
  assert.ok(res.redSegments.length >= 1, `Forventede mindst 1 rød linje, fik ${res.redSegments.length}`);
  assert.ok(res.redSegments[0].spanPx >= 120, `Forventede længde >= 120 px, fik ${res.redSegments[0].spanPx}`);
  assert.ok(res.o45Candidates.length >= 1, `Forventede mindst 1 O45-stribe-klynge, fik ${res.o45Candidates.length}`);
  assert.ok(res.yellowSigns.length >= 1, `Forventede mindst 1 gult omkørselsskilt, fik ${res.yellowSigns.length}`);
  assert.ok(res.yellowPixelRatio > 0.005, 'Skal registrere gul omkørsel separat');
});

await test('matchGrayTemplate genfinder bruger-gemt skabelon på rigtig position', () => {
  const width = 80;
  const height = 60;
  const data = new Uint8ClampedArray(width * height * 4).fill(180);
  const tplW = 10;
  const tplH = 10;
  const tpl = new Float32Array(tplW * tplH);
  // Create distinctive striped template
  for (let y = 0; y < tplH; y++) {
    for (let x = 0; x < tplW; x++) {
      const val = (x + y) % 4 < 2 ? 30 : 240;
      tpl[y * tplW + x] = val;
      // Place template at (36, 24)
      const o = ((24 + y) * width + (36 + x)) * 4;
      data[o] = data[o + 1] = data[o + 2] = val;
      data[o + 3] = 255;
    }
  }
  const hits = matchGrayTemplate({ width, height, data }, tpl, tplW, tplH, { threshold: 0.9, step: 2 });
  assert.ok(hits.length >= 1, 'Forventede skabelonmatch');
  const cx = hits[0].nx * width;
  const cy = hits[0].ny * height;
  assert.ok(Math.abs(cx - 41) <= 2 && Math.abs(cy - 29) <= 2, `Forventede match ved (41,29), fik (${cx.toFixed(1)},${cy.toFixed(1)})`);
});

console.log('\n=== 5. UI, kortlag, geometri & ZIP-eksport ===');

await test('index.html har alle 3 kortlag, 2-punkts overlay, 90°-rotation og privatlivsadvarsel', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const id of [
    'btn-map-osm',
    'btn-map-df-skaerm',
    'btn-map-aerial',
    'df-token-input',
    'region-select',
    'btn-analyze-classic',
    'btn-force-ocr',
    'btn-auto-overlay',
    'btn-stop-overlay',
    'btn-auto-overlay-split',
    'btn-start-calibrate',
    'btn-new-closure-seg',
    'btn-mode-pan',
    'btn-plan-rotate',
    'overlay-opacity',
    'btn-nudge-left',
    'btn-nudge-grow',
    'btn-project-cv',
    'btn-check-routes',
    'results-card',
    'results-summary',
    'results-list',
    'btn-copy-report',
    'btn-export-zip',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Mangler element #${id} i index.html`);
  }
  assert.ok(html.includes('ukrypteret') && html.includes('personoplysninger'), 'Mangler privatlivsadvarsel i index.html');
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  assert.ok(appSrc.includes('r.localPoly') && appSrc.includes('r.dirTxt') && appSrc.includes('r.minDistClosure'), 'app.js skal tegne busruter ud fra localPoly/dirTxt/minDistClosure fra shared-routes.js');
});

await test('shared-routes.js og shared-zip.js fungerer i vejarb-klassisk namespace', () => {
  const storage = getCorrectionStorageNames('/vejarb-klassisk/', 'vejarb-klassisk');
  assert.equal(storage.storageKey, 'vejarb-klassisk_saved_corrections');
  assert.equal(storage.dbName, 'vejarb-klassisk_correction_files');

  const used = new Set();
  const safe = sanitizeAttachmentZipName('../../Skilteplan ÆØÅ.pdf', 'application/pdf', used);
  assert.ok(!safe.includes('..') && safe.endsWith('.pdf'));

  const zip = buildZipBytes([{ name: 'sager.json', data: new TextEncoder().encode('[]') }]);
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);

  assert.equal(getDefaultCheckDates().length, 7);
  assert.ok(polyLengthM([[57.0, 9.9], [57.001, 9.9]], 57.0) > 105);
  assert.equal(
    hasSelfRetracingSpike(
      [[56.8596, 9.418], [56.8598, 9.414], [56.8601, 9.411]],
      [[56.8601, 9.411], [56.8598, 9.414], [56.8596, 9.418], [56.863, 9.412]]
    ),
    true
  );
  const fakeOsrm = {
    geometry: { coordinates: [[9.278, 57.0365], [9.2786, 57.0399], [9.295, 57.0399]] },
    legs: [{ steps: [{ name: 'Tværvej A', distance: 380 }, { name: 'Hovedvej B', distance: 1000 }] }],
  };
  assert.ok(polyLengthM(trimOsrmRouteToPreferredRoad(fakeOsrm, 'Hovedvej B'), 57.0399) > 940);
});

await test('lookupHouseAddress afviser forkerte vejnavne (fx Sønder Truevej ved søgning på Nordre Truevej)', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('photon.komoot.io')) {
        return {
          ok: true,
          json: async () => ({
            features: [
              {
                geometry: { coordinates: [9.821, 56.723] },
                properties: {
                  countrycode: 'DK',
                  street: 'Sønder Truevej',
                  housenumber: '3',
                  postcode: '9500',
                  city: 'Hobro',
                },
              },
            ],
          }),
        };
      }
      if (u.includes('nominatim.openstreetmap.org')) {
        return {
          ok: true,
          json: async () => [
            {
              lat: '56.723',
              lon: '9.821',
              display_name: 'Sønder Truevej 3, 9500 Hobro',
              address: { road: 'Sønder Truevej', house_number: '3', postcode: '9500', town: 'Hobro' },
            },
          ],
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const hit = await lookupHouseAddress('Nordre Truevej', '3', {
      city: 'Vebbestrup',
      regionId: 'nordjylland',
      requireExactHouse: true,
    });
    assert.equal(hit, null, 'Må aldrig returnere Sønder Truevej 3 når der søges på Nordre Truevej 3');
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('matchPlanImageToBasemap genfinder nord-op kort trods røde pile, gule skilte og hvid titelblok — og afviser støjkort', () => {
  const bw = 400;
  const bh = 400;
  const baseData = new Uint8ClampedArray(bw * bh * 4);
  const paintRect = (buf, w, h, x0, y0, x1, y1, r, g, b) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
        const o = (y * w + x) * 4;
        buf[o] = r;
        buf[o + 1] = g;
        buf[o + 2] = b;
        buf[o + 3] = 255;
      }
    }
  };
  const drawLine = (buf, w, h, x0, y0, x1, y1, thick, r, g, b) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1) * 2;
    for (let s = 0; s <= steps; s++) {
      const x = Math.round(x0 + ((x1 - x0) * s) / steps);
      const y = Math.round(y0 + ((y1 - y0) * s) / steps);
      paintRect(buf, w, h, x - thick, y - thick, x + thick + 1, y + thick + 1, r, g, b);
    }
  };

  // Synthetic basemap: warm beige land + distinct non-symmetric road network + lake
  paintRect(baseData, bw, bh, 0, 0, bw, bh, 242, 239, 233);
  paintRect(baseData, bw, bh, 220, 90, 290, 155, 170, 211, 223); // lake
  paintRect(baseData, bw, bh, 95, 225, 165, 285, 198, 227, 175); // forest
  drawLine(baseData, bw, bh, 20, 180, 380, 235, 3, 185, 180, 170);
  drawLine(baseData, bw, bh, 170, 15, 205, 385, 3, 180, 175, 165);
  drawLine(baseData, bw, bh, 70, 80, 330, 320, 2, 195, 190, 180);
  drawLine(baseData, bw, bh, 80, 310, 320, 110, 2, 190, 185, 175);
  drawLine(baseData, bw, bh, 110, 130, 260, 145, 2, 185, 180, 175);
  drawLine(baseData, bw, bh, 145, 240, 295, 260, 2, 185, 180, 175);

  // Extract a cropped sub-region (x: 80..320, y: 100..280 => 240x180) as plan and add red closure + yellow signs + white title block
  const sx = 80;
  const sy = 100;
  const pw = 240;
  const ph = 180;
  const planData = new Uint8ClampedArray(pw * ph * 4);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const so = ((sy + y) * bw + (sx + x)) * 4;
      const po = (y * pw + x) * 4;
      planData[po] = Math.min(248, baseData[so] + 4);
      planData[po + 1] = Math.min(248, baseData[so + 1] + 2);
      planData[po + 2] = Math.max(0, baseData[so + 2] - 3);
      planData[po + 3] = 255;
    }
  }
  // Add red closure arrow, yellow detour sign, and solid-white bottom-left title block
  drawLine(planData, pw, ph, 55, 65, 135, 95, 3, 225, 25, 25);
  paintRect(planData, pw, ph, 115, 28, 145, 44, 245, 220, 30);
  paintRect(planData, pw, ph, 0, 132, 72, 180, 255, 255, 255);

  const c = latLonToMercator(56.73, 9.82);
  const mercBounds = { minX: c.x - 4000, maxX: c.x + 4000, minY: c.y - 4000, maxY: c.y + 4000 };
  const res = matchPlanImageToBasemap(
    { width: pw, height: ph, data: planData },
    { width: bw, height: bh, data: baseData },
    mercBounds
  );
  assert.ok(res && res.transform, 'Skal finde et sikkert billedmatch for nord-op kort trods røde/gule skilte og titelblok');
  assert.ok(res.score >= 0.45 && res.psr >= 5.5, `Forventede høj score/PSR, fik score=${res.score}, psr=${res.psr}`);

  // Check predicted center of plan against ground-truth center in Mercator
  const predCenter = planToLatLon(res.transform, 0.5, 0.5);
  const predM = latLonToMercator(predCenter.lat, predCenter.lon);
  const trueX = mercBounds.minX + ((sx + pw / 2) / bw) * (mercBounds.maxX - mercBounds.minX);
  const trueY = mercBounds.maxY - ((sy + ph / 2) / bh) * (mercBounds.maxY - mercBounds.minY);
  const errM = Math.hypot(predM.x - trueX, predM.y - trueY);
  assert.ok(errM < 60, `Forventede centerfejl < 60 m i Mercator, fik ${errM.toFixed(1)} m`);

  // Negative control: completely different basemap with orthogonal hatching must return null
  const noiseBase = new Uint8ClampedArray(bw * bh * 4);
  paintRect(noiseBase, bw, bh, 0, 0, bw, bh, 242, 239, 233);
  for (let i = 20; i < bw; i += 37) drawLine(noiseBase, bw, bh, i, 0, i, bh - 1, 2, 180, 180, 180);
  const negRes = matchPlanImageToBasemap(
    { width: pw, height: ph, data: planData },
    { width: bw, height: bh, data: noiseBase },
    mercBounds
  );
  assert.equal(negRes, null, 'Skal afvise et helt andet baggrundskort (0 falske positiver)');

  // Scale-extraction & Mercator width estimation + nudge helper
  assert.equal(extractMapScaleFromText('Powered by MapCentia 1 : 25000'), 25000);
  assert.equal(extractMapScaleFromText('Målforhold 1:20.000 Dato 28-09-2026'), 20000);
  assert.equal(extractMapScaleFromText('Kl. 1:30:00 og etape 1:10'), null);
  const estW = estimatePlanMercatorWidth(25000, 1684, 56.67); // A2 = 594 mm
  assert.ok(estW > 25000 && estW < 29000, `Forventede ~27000 m Mercator for A2 1:25000, fik ${estW}`);

  const nudged = nudgeOverlayTransform(res.transform, { dxFrac: 0.02, dyFrac: -0.02, scaleFactor: 1.05 });
  assert.ok(nudged && Math.abs(nudged.scaleMPerUnit / res.transform.scaleMPerUnit - 1.05) < 1e-4);

  // 90°-rotated plan (rotate planData 90° CCW so 90° CW restores north-up!) must match at rotationDeg=90
  const rpw = ph;
  const rph = pw;
  const rotPlanData = new Uint8ClampedArray(rpw * rph * 4);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      // Original (x, y) goes to CCW-rotated (rx = y, ry = pw - 1 - x)
      const rx = y;
      const ry = pw - 1 - x;
      const so = (y * pw + x) * 4;
      const ro = (ry * rpw + rx) * 4;
      rotPlanData[ro] = planData[so];
      rotPlanData[ro + 1] = planData[so + 1];
      rotPlanData[ro + 2] = planData[so + 2];
      rotPlanData[ro + 3] = 255;
    }
  }
  const rotRes = matchPlanImageToBasemap(
    { width: rpw, height: rph, data: rotPlanData },
    { width: bw, height: bh, data: baseData },
    mercBounds,
    { rotations: [0, 90, 270, 180] }
  );
  assert.ok(rotRes && rotRes.rotationDeg === 90, `Forventede 90°-roteret billedmatch, fik ${JSON.stringify(rotRes?.rotationDeg)}`);
  // Physical scale guard must reject impossible scale bounds
  const blockedScale = matchPlanImageToBasemap(
    { width: pw, height: ph, data: planData },
    { width: bw, height: bh, data: baseData },
    mercBounds,
    { minMercW: 20000, maxMercW: 30000 }
  );
  assert.equal(blockedScale, null, 'Skal afvise billedmatch uden for den fysiske målestok');

  // Detour-only roads ("omkørselsmulighed via. Holmegårdsvej og Kløvermarksvej") must NOT become closed junctions
  const detParsed = parseDanishClosureText(
    'Afspærringsplan Etape 2 Blåsigvej Øst, Hjørring\nDer er ligeledes omkørselsmulighed via. Holmegårdsvej og Kløvermarksvej.',
    'Blåsigvej omkørsel 1.0.pdf'
  );
  assert.equal(detParsed.primaryStreet, 'Blåsigvej');
  assert.equal(detParsed.junctions.length, 0, 'Omkørselsveje må ikke registreres som spærrede vejkryds');
  assert.ok(detParsed.detourStreets.includes('Holmegårdsvej') && detParsed.detourStreets.includes('Kløvermarksvej'));

  // O45 sub-clusters within 14 m merge cleanly and yield an o45-barriers segment between the two O45 barriers
  const tfO45 = computeHelmertTransform({ x: 0, y: 0 }, { x: 1, y: 1 }, { lat: 57.466, lon: 9.985 }, { lat: 57.461, lon: 9.993 }, { aspect: 0.707 });
  const o45Proj = projectClosureThroughTransform(tfO45, {
    o45Candidates: [
      { nx: 0.575, ny: 0.316 },
      { nx: 0.555, ny: 0.316 },
      { nx: 0.560, ny: 0.494 },
    ],
  });
  assert.equal(o45Proj?.source, 'o45-barriers');
  assert.equal(o45Proj?.o45Points?.length, 2, 'Tætte O45-subklynger (<= 14 m) skal sammenlægges til én bom');
  assert.equal(o45Proj?.segments?.[0]?.length, 2, 'Skal returnere præcist start/slut-par mellem de 2 O45-bomme');

  // O45 calloutTip overrides icon center so leader-line tips anchor directly on the road
  const calloutProj = projectClosureThroughTransform(tfO45, {
    o45Candidates: [
      { nx: 0.50, ny: 0.72, calloutTip: { nx: 0.50, ny: 0.84, lenPx: 60 } },
      { nx: 0.65, ny: 0.72, calloutTip: { nx: 0.65, ny: 0.84, lenPx: 60 } },
    ],
  });
  assert.equal(calloutProj?.source, 'o45-barriers');
  assert.ok(calloutProj?.o45Points?.every((p) => Math.abs(p.ny - 0.84) < 1e-4), 'Skal projicere calloutTip-spidsen i stedet for O45-ikonets centrum');

  // High-res O45 detector finds small O45 barriers on yellow highways & filters thin red callout arrows from yellow info boxes
  const cw = 800, ch = 400;
  const img = new Uint8ClampedArray(cw * ch * 4).fill(245);
  for (let i = 3; i < img.length; i += 4) img[i] = 255;
  const setPx = (x, y, r, g, b) => {
    if (x < 0 || x >= cw || y < 0 || y >= ch) return;
    const p = (y * cw + x) * 4;
    img[p] = r; img[p + 1] = g; img[p + 2] = b; img[p + 3] = 255;
  };
  // Draw a large yellow info box on the left + a thin red callout arrow starting from its border
  for (let y = 100; y < 220; y++) {
    for (let x = 60; x < 180; x++) setPx(x, y, 245, 215, 65);
  }
  for (let t = 0; t <= 160; t++) {
    setPx(178 + t, 160 + Math.round(t * 0.2), 235, 35, 35);
    setPx(178 + t, 161 + Math.round(t * 0.2), 235, 35, 35);
  }
  // Draw a small 3-stripe O45 barrier sitting on a yellow highway (stripes 5x3 px separated by 3 px white gaps)
  for (let y = 260; y < 290; y++) {
    for (let x = 420; x < 520; x++) setPx(x, y, 248, 226, 120);
  }
  for (let s = 0; s < 3; s++) {
    const sy = 265 + s * 7;
    for (let dy = 0; dy < 4; dy++) {
      for (let dx = 0; dx < 8; dx++) setPx(460 + dx, sy + dy, 232, 30, 30);
    }
    for (let dy = 4; dy < 7; dy++) {
      for (let dx = 0; dx < 8; dx++) setPx(460 + dx, sy + dy, 255, 255, 255);
    }
  }
  const cvRes = detectClosureFeaturesFromImageData({ width: cw, height: ch, data: img });
  assert.ok(cvRes.o45Candidates.length >= 1, 'Skal finde lille O45-bom på gul landevej i høj opløsning');
  assert.equal(cvRes.redSegments.length, 0, 'Tynd rød henvisningspil fra gul infoboks skal filtreres fra');

  // Red-bordered O45 barrier (single red frame with enclosed white stripes) is detected even next to a red dashed detour line
  const bw2 = 800, bh2 = 400;
  const img2 = new Uint8ClampedArray(bw2 * bh2 * 4).fill(245);
  for (let i = 3; i < img2.length; i += 4) img2[i] = 255;
  const setPx2 = (x, y, r, g, b) => {
    if (x < 0 || x >= bw2 || y < 0 || y >= bh2) return;
    const p = (y * bw2 + x) * 4;
    img2[p] = r; img2[p + 1] = g; img2[p + 2] = b; img2[p + 3] = 255;
  };
  // Draw a long red dashed detour line (30 dashes) — must NOT become an O45 barrier
  for (let d = 0; d < 30; d++) {
    const dx0 = 120 + d * 14;
    for (let dx = 0; dx < 7; dx++) {
      for (let dy = 0; dy < 3; dy++) setPx2(dx0 + dx, 80 + dy, 232, 35, 35);
    }
  }
  // Draw a red-bordered O45 barrier with 3 enclosed white stripes
  for (let y = 200; y <= 230; y++) {
    for (let x = 340; x <= 420; x++) setPx2(x, y, 232, 35, 35);
  }
  for (let s = 0; s < 3; s++) {
    const sx0 = 350 + s * 22;
    for (let y = 204; y <= 226; y++) {
      for (let x = sx0; x < sx0 + 11; x++) setPx2(x, y, 255, 255, 255);
    }
  }
  const cvRes2 = detectClosureFeaturesFromImageData({ width: bw2, height: bh2, data: img2 });
  assert.equal(cvRes2.o45Candidates.length, 1, 'Skal finde rød-indrammet O45-bom og afvise lang rød stiplet omkørselslinje');
  assert.equal(cvRes2.o45Candidates[0].source, 'o45-bordered-barrier');

  // Long rural O45 pair (~2.2 km apart, <= 5000 m) projects cleanly as o45-barriers
  const tfRural = computeHelmertTransform({ x: 0, y: 0 }, { x: 1, y: 1 }, { lat: 56.71, lon: 9.75 }, { lat: 56.63, lon: 9.95 }, { aspect: 2.0 });
  const ruralO45 = projectClosureThroughTransform(tfRural, {
    o45Candidates: [
      { nx: 0.34, ny: 0.81 },
      { nx: 0.43, ny: 0.68 },
    ],
  });
  assert.equal(ruralO45?.source, 'o45-barriers', 'Skal forbinde O45-bomme på 2-5 km landevejsstrækninger');
  assert.equal(ruralO45?.segments?.[0]?.length, 2);

  // 4-way junction closure (4 O45 barriers, e.g. Ravnkilde) builds a 3-edge MST connecting all 4 barriers
  const mst4 = buildO45SpanningEdges([
    { lat: 56.7590, lon: 9.7540 },
    { lat: 56.7618, lon: 9.7556 },
    { lat: 56.7600, lon: 9.7595 },
    { lat: 56.7625, lon: 9.7596 },
  ]);
  assert.equal(mst4.length, 3, '4 O45-bomme skal forbindes med 3 spærrede grene via MST');
});

console.log(`\nFærdig: ${passed} tests gennemført${process.exitCode ? ' (MED FEJL)' : ' (ALLE BESTÅET)'}.`);
