// Fælles scorings- og sammenligningsmotor til lokal selvtest af vejarb-klassisk (100 % uden AI)

import { distPointToSegM, minDistBetweenPolylines, polyLengthM } from '../shared-routes.js';

export function haversineM(a, b) {
  if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(a.lon) || !Number.isFinite(b.lat) || !Number.isFinite(b.lon)) {
    return Infinity;
  }
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function normalizeNameKey(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s*\(\+\d+\s*kort\)\s*/g, '')
    .replace(/\s*\(side\s+\d+\/\d+\)\s*/g, '')
    .replace(/\.(?:pdf|png|jpe?g|webp)$/i, '')
    .replace(/æ/g, 'ae')
    .replace(/ø/g, 'oe')
    .replace(/å/g, 'aa')
    .replace(/[^a-z0-9]+/g, '');
}

export function normalizeCaseRecord(raw, idx = 0) {
  // Support both vejarb2 (rettelser.json: userAfter.segments / aiBefore.segments) and vejarb-klassisk (sager.json: closurePts)
  let segs = [];
  if (Array.isArray(raw?.userAfter?.segments) && raw.userAfter.segments.length) {
    segs = raw.userAfter.segments;
  } else if (Array.isArray(raw?.closurePts) && raw.closurePts.length >= 2) {
    segs = [raw.closurePts, ...(Array.isArray(raw.extraClosureSegments) ? raw.extraClosureSegments : [])];
  } else if (Array.isArray(raw?.aiBefore?.segments) && raw.aiBefore.segments.length) {
    segs = raw.aiBefore.segments;
  }
  segs = segs.filter((s) => Array.isArray(s) && s.length >= 2);

  const allPts = segs.flat();
  let gtCenter = null;
  if (allPts.length) {
    const avgLat = allPts.reduce((s, p) => s + Number(p[0]), 0) / allPts.length;
    const avgLon = allPts.reduce((s, p) => s + Number(p[1]), 0) / allPts.length;
    gtCenter = { lat: Number(avgLat.toFixed(6)), lon: Number(avgLon.toFixed(6)) };
  } else if (raw?.center && Number.isFinite(raw.center.lat) && Number.isFinite(raw.center.lon)) {
    gtCenter = { lat: Number(raw.center.lat), lon: Number(raw.center.lon) };
  }

  let totalMeters = 0;
  for (const s of segs) totalMeters += polyLengthM(s, s[0][0]);

  const attFile =
    raw?.attachments?.[0]?.fileName ||
    raw?.attachments?.[0]?.zipPath?.split('/').pop() ||
    '';

  return {
    id: raw?.id || `case_${idx + 1}`,
    fileName: raw?.fileName || attFile || `Sag ${idx + 1}`,
    attachmentName: attFile,
    gtAddress: raw?.address || [raw?.street, raw?.postcode, raw?.city].filter(Boolean).join(', '),
    gtStreet: raw?.closedStreet || raw?.street || '',
    gtCenter,
    gtSegments: segs,
    gtTotalMeters: Math.round(totalMeters),
    note: raw?.note || '',
  };
}

export function matchFileForCase(rec, availableFiles) {
  if (!Array.isArray(availableFiles) || !availableFiles.length) return null;
  const targets = [rec.attachmentName, rec.fileName]
    .map((n) => ({ raw: n, key: normalizeNameKey(n) }))
    .filter((t) => t.key.length >= 3);

  const indexed = availableFiles.map((fp) => {
    const base = fp.split(/[\\/]/).pop();
    return { path: fp, base, key: normalizeNameKey(base) };
  });

  for (const t of targets) {
    const exact = indexed.find((f) => f.key === t.key);
    if (exact) return exact.path;
  }
  for (const t of targets) {
    if (t.key.length < 5) continue;
    const partial = indexed.find((f) => f.key.includes(t.key) || t.key.includes(f.key));
    if (partial) return partial.path;
  }
  return null;
}

export function distPointToSegmentsM(pt, segments) {
  if (!pt || !Array.isArray(segments) || !segments.length) return Infinity;
  let best = Infinity;
  const refLat = pt.lat;
  for (const seg of segments) {
    for (let i = 1; i < seg.length; i++) {
      const d = distPointToSegM([pt.lat, pt.lon], seg[i - 1], seg[i], refLat);
      if (d < best) best = d;
    }
  }
  return best;
}

export function evaluateCaseResult(rec, pred) {
  const gtCenter = rec.gtCenter;
  const predCenter = pred?.center || null;

  let centerDistM = null;
  let distToGtLineM = null;
  if (predCenter && gtCenter) {
    centerDistM = Math.round(haversineM(predCenter, gtCenter));
    if (rec.gtSegments.length) {
      distToGtLineM = Math.round(distPointToSegmentsM(predCenter, rec.gtSegments));
    }
  }

  // Effective location error = min(distance to GT center, distance to GT closure polyline)
  const effectiveLocErrM =
    centerDistM == null
      ? null
      : distToGtLineM != null
        ? Math.min(centerDistM, distToGtLineM)
        : centerDistM;

  let status = 'fail';
  if (effectiveLocErrM != null) {
    if (effectiveLocErrM <= 500) status = 'pass';
    else if (effectiveLocErrM <= 3000) status = 'near';
  }

  // Auto-drawn closure polyline evaluation (when endpoints/autoSegments were produced)
  let autoLineDistM = null;
  if (Array.isArray(pred?.autoSegments) && pred.autoSegments.length && rec.gtSegments.length) {
    let best = Infinity;
    for (const pSeg of pred.autoSegments) {
      for (const gSeg of rec.gtSegments) {
        const d = minDistBetweenPolylines(pSeg, gSeg, gSeg[0][0]);
        if (d < best) best = d;
      }
    }
    if (Number.isFinite(best)) autoLineDistM = Math.round(best);
  }

  return {
    id: rec.id,
    fileName: rec.fileName,
    matchedFile: pred?.matchedFile || '',
    gtAddress: rec.gtAddress,
    gtStreet: rec.gtStreet,
    status,
    effectiveLocErrM,
    centerDistM,
    autoLineDistM,
    hasAutoOverlay: Boolean(pred?.autoOverlayLabel),
    autoOverlayLabel: pred?.autoOverlayLabel || '',
    method: pred?.method || '',
    foundStreet: pred?.primaryStreet || '',
    foundPostcode: pred?.postcode || '',
    foundCity: pred?.city || '',
    foundMunicipality: pred?.municipality || '',
    pdfChars: pred?.pdfChars ?? 0,
    usedOcr: Boolean(pred?.usedOcr),
    vectorRedCount: pred?.vectorRedCount ?? 0,
    pixelRedCount: pred?.pixelRedCount ?? 0,
    o45Count: pred?.o45Count ?? 0,
    yellowSignCount: pred?.yellowSignCount ?? 0,
    durationMs: pred?.durationMs ?? 0,
    failReason:
      status === 'pass'
        ? ''
        : !pred?.matchedFile
          ? 'Manglende PDF-fil'
          : effectiveLocErrM == null
            ? pred?.pdfChars < 25 && !pred?.usedOcr
              ? 'Ingen PDF-tekstlag (billede — kør med --ocr)'
              : 'Ingen kendt dansk vej/område fundet'
            : `Forkert sted (${(effectiveLocErrM / 1000).toFixed(1)} km væk: ${pred?.primaryStreet || '?'}, ${pred?.postcode || ''} ${pred?.city || ''})`,
  };
}

export function diffReports(currentResults, prevReport) {
  if (!prevReport || !Array.isArray(prevReport.results)) return null;
  const rank = { fail: 0, near: 1, pass: 2 };
  const prevById = new Map(prevReport.results.map((r) => [r.id, r]));
  let improved = 0;
  let regressed = 0;
  const details = [];
  for (const cur of currentResults) {
    const prev = prevById.get(cur.id);
    if (!prev) continue;
    const d = rank[cur.status] - rank[prev.status];
    if (d > 0) {
      improved++;
      details.push(`+ ${cur.fileName}: ${prev.status} -> ${cur.status}`);
    } else if (d < 0) {
      regressed++;
      details.push(`- ${cur.fileName}: ${prev.status} -> ${cur.status}`);
    }
  }
  return { improved, regressed, details };
}

export function formatMarkdownReport(report) {
  const icon = { pass: '✅', near: '🟡', fail: '❌' };
  const lines = [
    `# vejarb-klassisk Selvtest-rapport`,
    '',
    `- **Tidspunkt:** ${report.runAt}`,
    `- **Tilstand:** ${report.mode}`,
    `- **Resultat:** **${report.counts.pass}/${report.counts.total}** ramt rigtig vej/område (${report.passRatePct} %), **${report.counts.near}** nærliggende (< 3 km), **${report.counts.fail}** fejlet`,
    `- **Auto-tegnet linje:** ${report.counts.autoLine} · **Auto-overlay:** ${report.counts.autoOverlay}`,
  ];
  if (report.diff) {
    lines.push(`- **Ændring siden forrige kørsel:** +${report.diff.improved} forbedret, -${report.diff.regressed} regressioner`);
  }
  lines.push(
    '',
    '| Status | Filnavn | Facit | Fundet | Afstand | Auto-linje / Overlay | PDF-tegn | Metode / Årsag |',
    '| --- | --- | --- | --- | ---: | --- | ---: | --- |'
  );
  for (const r of report.results) {
    const dist = r.effectiveLocErrM != null ? `${r.effectiveLocErrM} m` : '—';
    const autoCol =
      r.autoLineDistM != null
        ? `Linje (${r.autoLineDistM} m)`
        : r.hasAutoOverlay
          ? `Overlay`
          : '—';
    const found = [r.foundStreet, r.foundPostcode, r.foundCity || r.foundMunicipality].filter(Boolean).join(', ') || '—';
    const note = r.failReason || r.method || '—';
    lines.push(
      `| ${icon[r.status] || '❌'} | ${r.fileName} | ${r.gtAddress || r.gtStreet || '—'} | ${found} | ${dist} | ${autoCol} | ${r.pdfChars} | ${note} |`
    );
  }
  return lines.join('\n') + '\n';
}
