# vejarb-klassisk — Vejarbejde & Busruter (100 % uden AI)

Browser-baseret værktøj til at vurdere hvilke busruter (inkl. skolebusser) der påvirkes af vejarbejde ud fra skilteplaner (PDF/billeder) eller ren tekst — **helt uden AI, LLM'er, betaling eller AI API-nøgler**.

## Sådan virker det (klassiske, deterministiske værktøjer)

1. **PDF-tekstlag, GeoPDF & dansk OCR (`doc-extract.js`)**:
   - Læser tekstlag med `(x, y)`-positioner (titelblok + vejnavne) og evt. indlejret GeoPDF-georeferering via `pdf.js`.
   - Automatisk lokal dansk OCR-fallback (`Tesseract.js` i WebAssembly) på scannede PDF'er og billeder.
2. **Dansk regelparser + OpenStreetMap (`Photon` / `Nominatim` / `Overpass`) (`dk-parser.js`)**:
   - Udtrækker postnummer, by, vejnavne, husnummerintervaller (`mellem nr. 10 og 24`), tværveje (`mellem A og B`), kryds og afstande — og filtrerer entreprenør-/rådgiverstøj fra.
   - Slår vejnavne, husnumre og kryds op uden API-nøgle via **Photon**, **Nominatim** og **Overpass** — inkl. multi-vej triangulering, der vælger den rigtige by ud fra sidevejene på kortet, selv når postnummeret mangler.
3. **Klassisk PDF-vektor- & billeddetektion (`cv-detect.js`)**:
   - Udtrækker røde spærringslinjer og farvede arbejdsområder både direkte fra PDF'ens vektorstier (`pdf.js getOperatorList`) og via klassisk HSV-farvesegmentering + O45-rød/hvid-stribedetektion i Canvas.
   - Lokalt skabelonbibliotek (gem egne O45-udsnit til deterministisk template matching).
4. **2-punkts kort-kalibrering & gennemsigtigt overlay (`geo-overlay.js`)**:
   - Lægger enhver skilteplan (uanset skala eller skæv rotation) som et gennemsigtigt, korrekt roteret overlay direkte oven på Leaflet-kortet ved blot 2 klik-par (2D Helmert-transformation i Web Mercator).
   - Projicerer automatisk detekterede røde linjer/O45-markører over i GPS og snapper dem til vejnettet via OSRM/OSM.
5. **Kortlag**:
   - **OpenStreetMap** og **Satellitfoto** virker ud af boksen.
   - **Dataforsyningen Skærmkort** og **Dataforsyningen Ortofoto** indbygget (kræver kun et gratis offentligt token fra `dataforsyningen.dk`, som gemmes lokalt i browseren).
6. **Busrute-tjek (`shared-routes.js`)**:
   - Tjekker alle afgange over 7 dage via Ruteplan (HAFAS) og adskiller direkte berørte ruter, omkørsler og uafhængige ruter.

## Lokal start & tests

```bash
npm start
# Åbn http://127.0.0.1:3002

npm test
```

Kan også udgives direkte på **GitHub Pages** uden backend — al PDF-læsning, OCR, billedanalyse, Photon-, Nominatim-, Overpass-, OSRM- og Ruteplan-kald kører direkte i browseren.
