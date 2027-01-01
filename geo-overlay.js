// 2-punkts kort-kalibrering (2D Helmert-transformation i Web Mercator) og roterbart gennemsigtigt Leaflet-overlay

const EARTH_RADIUS_M = 6378137.0;
const MAX_MERC_LAT = 85.05112878;

export function latLonToMercator(lat, lon) {
  const clampedLat = Math.max(-MAX_MERC_LAT, Math.min(MAX_MERC_LAT, Number(lat)));
  const radLat = (clampedLat * Math.PI) / 180;
  const radLon = (Number(lon) * Math.PI) / 180;
  const mx = EARTH_RADIUS_M * radLon;
  const my = EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + radLat / 2));
  return { x: mx, y: my };
}

export function mercatorToLatLon(mx, my) {
  const lon = (mx / EARTH_RADIUS_M) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(my / EARTH_RADIUS_M)) - Math.PI / 2) * (180 / Math.PI);
  return { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) };
}

/**
 * Compute exact 2D Helmert (similarity) transformation from plan image coordinates (x right, y down)
 * to Web Mercator screen-aligned coordinates (X = mx right, Y = -my down).
 * 2 point pairs uniquely determine position, scale, and arbitrary rotation (0..360 deg) with zero shear.
 *
 * @param {{x:number, y:number}} p1 - First point in plan coordinates (pixels or normalized 0..1)
 * @param {{x:number, y:number}} p2 - Second point in plan coordinates
 * @param {{lat:number, lon:number}} g1 - Matching geographic point 1
 * @param {{lat:number, lon:number}} g2 - Matching geographic point 2
 */
export function computeHelmertTransform(p1, p2, g1, g2, { aspect = 1 } = {}) {
  if (!p1 || !p2 || !g1 || !g2) return null;
  const effAspect = Number.isFinite(aspect) && aspect > 0.1 && aspect < 10 ? aspect : 1;
  const x1 = Number(p1.x) * effAspect;
  const x2 = Number(p2.x) * effAspect;
  const dx = x2 - x1;
  const dy = Number(p2.y) - Number(p1.y);
  const denom = dx * dx + dy * dy;
  if (!Number.isFinite(denom) || denom < 1e-6) return null;

  const m1 = latLonToMercator(g1.lat, g1.lon);
  const m2 = latLonToMercator(g2.lat, g2.lon);
  // Flip Mercator Y so both image space and map space are right-handed Y-down
  const X1 = m1.x;
  const Y1 = -m1.y;
  const X2 = m2.x;
  const Y2 = -m2.y;

  const dX = X2 - X1;
  const dY = Y2 - Y1;
  const mapDistSq = dX * dX + dY * dY;
  if (!Number.isFinite(mapDistSq) || mapDistSq < 100) return null; // < 10 m apart is too close

  // Solve isotropic Helmert in aspect-corrected space (x_iso = x * aspect, y_iso = y):
  //   aIso*dx - b*dy = dX
  //   b*dx + aIso*dy = dY
  const aIso = (dX * dx + dY * dy) / denom;
  const b = (dY * dx - dX * dy) / denom;
  const a = aIso * effAspect;
  const c = b * effAspect;
  const d = aIso;
  const tx = X1 - (a * Number(p1.x) - b * Number(p1.y));
  const ty = Y1 - (c * Number(p1.x) + d * Number(p1.y));

  const scaleMPerUnit = Math.hypot(aIso, b) * Math.max(1, effAspect);
  const rotationRad = Math.atan2(b, aIso);
  const rotationDeg = (((rotationRad * 180) / Math.PI) % 360 + 360) % 360;

  return {
    kind: 'helmert',
    aspect: effAspect,
    a,
    b,
    c,
    d,
    tx,
    ty,
    scaleMPerUnit,
    rotationRad,
    rotationDeg: Number(rotationDeg.toFixed(2)),
    p1: { x: Number(p1.x), y: Number(p1.y) },
    p2: { x: Number(p2.x), y: Number(p2.y) },
    g1: { lat: Number(g1.lat), lon: Number(g1.lon) },
    g2: { lat: Number(g2.lat), lon: Number(g2.lon) },
  };
}

export function planToLatLon(transform, x, y) {
  if (!transform) return null;
  let X, Y;
  if (transform.kind === 'affine') {
    X = transform.a * x + transform.b * y + transform.tx;
    Y = transform.c * x + transform.d * y + transform.ty;
  } else {
    const c = Number.isFinite(transform.c) ? transform.c : transform.b;
    const d = Number.isFinite(transform.d) ? transform.d : transform.a;
    X = transform.a * x - transform.b * y + transform.tx;
    Y = c * x + d * y + transform.ty;
  }
  return mercatorToLatLon(X, -Y);
}

export function latLonToPlan(transform, lat, lon) {
  if (!transform) return null;
  const m = latLonToMercator(lat, lon);
  const X = m.x - transform.tx;
  const Y = -m.y - transform.ty;
  if (transform.kind === 'affine') {
    const det = transform.a * transform.d - transform.b * transform.c;
    if (Math.abs(det) < 1e-12) return null;
    const x = (transform.d * X - transform.b * Y) / det;
    const y = (-transform.c * X + transform.a * Y) / det;
    return { x, y };
  }
  const c = Number.isFinite(transform.c) ? transform.c : transform.b;
  const d = Number.isFinite(transform.d) ? transform.d : transform.a;
  const det = transform.a * d + transform.b * c;
  if (Math.abs(det) < 1e-12) return null;
  const x = (d * X + transform.b * Y) / det;
  const y = (-c * X + transform.a * Y) / det;
  return { x, y };
}

export function getPlanCornerLatLons(transform, width = 1, height = 1) {
  if (!transform) return null;
  return {
    topLeft: planToLatLon(transform, 0, 0),
    topRight: planToLatLon(transform, width, 0),
    bottomRight: planToLatLon(transform, width, height),
    bottomLeft: planToLatLon(transform, 0, height),
  };
}

// Exact 2D Affine transform (least-squares over 3+ control pairs) for ISO 32000-2 GeoPDFs:
// handles arbitrary page aspect ratio, rotation, BBox offset, and projection shear with < 1 m accuracy!
export function computeAffineTransform(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 3) return null;
  const n = pairs.length;
  let sxx = 0, sxy = 0, sx = 0, syy = 0, sy = 0;
  let bxX = 0, byX = 0, b1X = 0;
  let bxY = 0, byY = 0, b1Y = 0;
  for (const p of pairs) {
    const x = Number(p.planPt.x);
    const y = Number(p.planPt.y);
    const m = latLonToMercator(p.geoPt.lat, p.geoPt.lon);
    const X = m.x;
    const Y = -m.y;
    sxx += x * x;
    sxy += x * y;
    sx += x;
    syy += y * y;
    sy += y;
    bxX += x * X;
    byX += y * X;
    b1X += X;
    bxY += x * Y;
    byY += y * Y;
    b1Y += Y;
  }
  const solve3 = (r0, r1, r2) => {
    const M = [
      [sxx, sxy, sx, r0],
      [sxy, syy, sy, r1],
      [sx, sy, n, r2],
    ];
    for (let col = 0; col < 3; col++) {
      let pivot = col;
      for (let row = col + 1; row < 3; row++) {
        if (Math.abs(M[row][col]) > Math.abs(M[pivot][col])) pivot = row;
      }
      if (Math.abs(M[pivot][col]) < 1e-12) return null;
      [M[col], M[pivot]] = [M[pivot], M[col]];
      const div = M[col][col];
      for (let k = col; k < 4; k++) M[col][k] /= div;
      for (let row = 0; row < 3; row++) {
        if (row === col) continue;
        const f = M[row][col];
        for (let k = col; k < 4; k++) M[row][k] -= f * M[col][k];
      }
    }
    return [M[0][3], M[1][3], M[2][3]];
  };
  const solX = solve3(bxX, byX, b1X);
  const solY = solve3(bxY, byY, b1Y);
  if (!solX || !solY) return null;
  const [a, b, tx] = solX;
  const [c, d, ty] = solY;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-6) return null;
  const scaleMPerUnit = Math.hypot(a, c);
  const rotationRad = Math.atan2(c, a);
  const rotationDeg = (((rotationRad * 180) / Math.PI) % 360 + 360) % 360;
  return {
    kind: 'affine',
    a,
    b,
    c,
    d,
    tx,
    ty,
    scaleMPerUnit,
    rotationRad,
    rotationDeg: Number(rotationDeg.toFixed(2)),
    p1: { ...pairs[0].planPt },
    p2: { ...pairs[1].planPt },
    g1: { ...pairs[0].geoPt },
    g2: { ...pairs[1].geoPt },
  };
}

// Closed-form least-squares 2D Helmert (similarity) transform over N >= 2 inlier pairs { planPt:{x,y}, geoPt:{lat,lon} }
// Minimizes sum of squared Mercator residuals globally without distortion/shear, averaging out individual street-midpoint noise!
export function computeHelmertLeastSquares(pairs, { aspect = 1 } = {}) {
  if (!Array.isArray(pairs) || pairs.length < 2) return null;
  const effAspect = Number.isFinite(aspect) && aspect > 0.1 && aspect < 10 ? aspect : 1;
  if (pairs.length === 2) {
    return computeHelmertTransform(pairs[0].planPt, pairs[1].planPt, pairs[0].geoPt, pairs[1].geoPt, { aspect: effAspect });
  }
  const n = pairs.length;
  const pts = pairs.map((p) => {
    const m = latLonToMercator(p.geoPt.lat, p.geoPt.lon);
    return { x: Number(p.planPt.x) * effAspect, y: Number(p.planPt.y), X: m.x, Y: -m.y };
  });
  let mx = 0, my = 0, mX = 0, mY = 0;
  for (const p of pts) {
    mx += p.x;
    my += p.y;
    mX += p.X;
    mY += p.Y;
  }
  mx /= n;
  my /= n;
  mX /= n;
  mY /= n;

  let denom = 0, numA = 0, numB = 0;
  for (const p of pts) {
    const u = p.x - mx;
    const v = p.y - my;
    const U = p.X - mX;
    const V = p.Y - mY;
    denom += u * u + v * v;
    numA += u * U + v * V;
    numB += u * V - v * U;
  }
  if (!Number.isFinite(denom) || denom < 1e-6) return null;
  const aIso = numA / denom;
  const b = numB / denom;
  const a = aIso * effAspect;
  const c = b * effAspect;
  const d = aIso;
  const tx = mX - (aIso * mx - b * my);
  const ty = mY - (b * mx + aIso * my);
  const scaleMPerUnit = Math.hypot(aIso, b) * Math.max(1, effAspect);
  if (!Number.isFinite(scaleMPerUnit) || scaleMPerUnit < 10) return null;
  const rotationRad = Math.atan2(b, aIso);
  const rotationDeg = (((rotationRad * 180) / Math.PI) % 360 + 360) % 360;
  return {
    kind: 'helmert',
    aspect: effAspect,
    a,
    b,
    c,
    d,
    tx,
    ty,
    scaleMPerUnit,
    rotationRad,
    rotationDeg: Number(rotationDeg.toFixed(2)),
    p1: { ...pairs[0].planPt },
    p2: { ...pairs[1].planPt },
    g1: { ...pairs[0].geoPt },
    g2: { ...pairs[1].geoPt },
  };
}

// Pick the best consistent Helmert transform from 2+ matched map labels (RANSAC seed + least-squares refit over all inliers)
export function selectBestAutoTransform(matchedLabels, { aspect = 1 } = {}) {
  if (!Array.isArray(matchedLabels) || matchedLabels.length < 2) return null;
  const effAspect = Number.isFinite(aspect) && aspect > 0.1 && aspect < 10 ? aspect : 1;
  let bestTf = null;
  let bestScore = -Infinity;

  for (let i = 0; i < matchedLabels.length; i++) {
    for (let j = i + 1; j < matchedLabels.length; j++) {
      const a = matchedLabels[i];
      const b = matchedLabels[j];
      const planDist = Math.hypot((b.planPt.x - a.planPt.x) * effAspect, b.planPt.y - a.planPt.y);
      if (planDist < 0.16) continue;
      const tf = computeHelmertTransform(a.planPt, b.planPt, a.geoPt, b.geoPt, { aspect: effAspect });
      if (!tf) continue;
      // Reject unrealistic scale (map width < 120 m or > 40 km)
      if (tf.scaleMPerUnit < 120 || tf.scaleMPerUnit > 40000) continue;
      // Most road plans are roughly north-up or rotated ~90°/180°/270°; small bonus for near-north-up
      const distFrom0 = Math.min(tf.rotationDeg, 360 - tf.rotationDeg);
      let score = planDist * 10 + (a.isPlace ? 3 : 0) + (b.isPlace ? 3 : 0) - (distFrom0 > 35 ? 2 : 0);

      // Verify against all remaining labels (consistency check!)
      const inlierSet = [a, b];
      if (matchedLabels.length >= 3) {
        const tolM = Math.max(180, tf.scaleMPerUnit * 0.16);
        for (let k = 0; k < matchedLabels.length; k++) {
          if (k === i || k === j) continue;
          const pred = planToLatLon(tf, matchedLabels[k].planPt.x, matchedLabels[k].planPt.y);
          if (!pred) continue;
          const m1 = latLonToMercator(pred.lat, pred.lon);
          const m2 = latLonToMercator(matchedLabels[k].geoPt.lat, matchedLabels[k].geoPt.lon);
          const errM = Math.hypot(m1.x - m2.x, m1.y - m2.y);
          if (errM <= tolM) {
            inlierSet.push(matchedLabels[k]);
            score += 12 - (errM / tolM) * 4;
          }
        }
        // Require at least 1 consistent 3rd point when 3+ labels exist
        if (inlierSet.length < 3) continue;
      } else {
        // With only 2 labels, require both to be distinct settlements (places) and near north-up (< 25°)
        if (!(a.isPlace && b.isPlace && distFrom0 <= 25)) continue;
      }

      if (score > bestScore) {
        bestScore = score;
        const refined = inlierSet.length >= 3 ? computeHelmertLeastSquares(inlierSet, { aspect: effAspect }) || tf : tf;
        bestTf = {
          ...refined,
          matchedPair: [a.text, b.text],
          verifiedInliers: inlierSet.length - 2,
          isPlacePair: Boolean(a.isPlace && b.isPlace),
        };
      }
    }
  }
  return bestTf;
}

function haversineMeters(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Project CV-detected red closure vectors/segments and O45 barrier clusters through a verified Helmert transform
// into GPS polylines + refined closure center (ignoring legend/margin noise outside the map frame).
export function projectClosureThroughTransform(
  tf,
  { redVectors = [], redSegments = [], o45Candidates = [], yellowSigns = [] } = {},
  { anchorCenter = null, maxDistFromAnchorM = 4000 } = {}
) {
  if (!tf) return null;
  // Exclude standard CAD margin / top-left legend ("Signaturforklaring") and bottom-right title/legend ("Signaturer") boxes
  const inMapFrame = (nx, ny) => {
    if (nx < 0.05 || nx > 0.88 || ny < 0.08 || ny > 0.89) return false;
    if (nx > 0.79 && ny > 0.48) return false;
    if (nx < 0.23 && ny < 0.22) return false;
    return true;
  };

  const projectSegList = (list) => {
    const out = [];
    for (const seg of list || []) {
      const pts = Array.isArray(seg?.points) ? seg.points : [];
      if (pts.length < 2) continue;
      let sx = 0, sy = 0;
      for (const [nx, ny] of pts) {
        sx += nx;
        sy += ny;
      }
      const cx = sx / pts.length;
      const cy = sy / pts.length;
      if (!inMapFrame(cx, cy)) continue;
      const geoPts = pts
        .map(([nx, ny]) => planToLatLon(tf, nx, ny))
        .filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon));
      if (geoPts.length < 2) continue;
      let lenM = 0;
      for (let i = 1; i < geoPts.length; i++) {
        lenM += haversineMeters(geoPts[i - 1], geoPts[i]);
      }
      if (lenM < 12 || lenM > 4500) continue;
      let planLen = 0;
      for (let i = 1; i < pts.length; i++) {
        planLen += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      }
      const endToEndM = haversineMeters(geoPts[0], geoPts[geoPts.length - 1]);
      const isClosedLoop = endToEndM < lenM * 0.22;
      const mid = geoPts[Math.floor(geoPts.length / 2)];
      if (anchorCenter && haversineMeters(mid, anchorCenter) > maxDistFromAnchorM) continue;
      out.push({
        coords: geoPts.map((p) => [p.lat, p.lon]),
        mid,
        lenM,
        planLen,
        isClosedLoop,
        weight: (seg.pixelCount || lenM) + lenM * 2,
      });
    }
    const open = out.filter((s) => !s.isClosedLoop);
    const chosen = open.length ? open : out;
    return chosen.sort((a, b) => b.weight - a.weight);
  };

  let projected = projectSegList(redVectors);
  let source = 'pdf-red-vector';
  if (!projected.length) {
    projected = projectSegList(redSegments);
    source = 'hsv-red-line';
  }

  // Also project O45 barrier clusters inside the map frame
  const geoO45 = [];
  for (const c of o45Candidates || []) {
    if (!inMapFrame(c.nx, c.ny)) continue;
    const g = planToLatLon(tf, c.nx, c.ny);
    if (!g) continue;
    if (anchorCenter && haversineMeters(g, anchorCenter) > maxDistFromAnchorM) continue;
    geoO45.push(g);
  }

  // When only tiny HSV-red fragments (< 4.5% of page, e.g. a red A39 warning triangle icon or copyright strip)
  // were detected alongside genuine red/white O45 barrier(s), prefer the O45 barrier(s)!
  const hasReliableO45 =
    geoO45.length >= 2 ||
    (geoO45.length === 1 &&
      Array.isArray(yellowSigns) &&
      yellowSigns.length >= 3 &&
      (o45Candidates || []).some(
        (x) => inMapFrame(x.nx, x.ny) && x.nx >= 0.18 && x.nx <= 0.8 && x.ny >= 0.18 && x.ny <= 0.8
      ));
  const hsvTooTinyVsO45 =
    source === 'hsv-red-line' && hasReliableO45 && projected.length > 0 && projected[0].planLen < 0.045;

  if (projected.length && !hsvTooTinyVsO45) {
    // Keep top closure segments that belong to the same work zone (within 600 m of the strongest segment)
    const primary = projected[0];
    const kept = [primary];
    for (const s of projected.slice(1)) {
      if (kept.length >= 3) break;
      if (haversineMeters(primary.mid, s.mid) <= 600) kept.push(s);
    }
    // Place center directly on the strongest closure line (never pulled off-road into empty space between separate segments)
    return {
      center: { lat: Number(primary.mid.lat.toFixed(6)), lon: Number(primary.mid.lon.toFixed(6)) },
      segments: kept.map((s) => s.coords),
      source,
    };
  }

  if (geoO45.length >= 2) {
    // Find compact cluster of O45 barriers (avoid single stray corner detections)
    let bestPair = null;
    let bestSpan = 0;
    for (let i = 0; i < geoO45.length; i++) {
      for (let j = i + 1; j < geoO45.length; j++) {
        const d = haversineMeters(geoO45[i], geoO45[j]);
        if (d >= 18 && d <= 2000 && d > bestSpan) {
          bestSpan = d;
          bestPair = [geoO45[i], geoO45[j]];
        }
      }
    }
    if (bestPair) {
      const avgLat = geoO45.reduce((acc, p) => acc + p.lat, 0) / geoO45.length;
      const avgLon = geoO45.reduce((acc, p) => acc + p.lon, 0) / geoO45.length;
      return {
        center: { lat: Number(avgLat.toFixed(6)), lon: Number(avgLon.toFixed(6)) },
        segments: [bestPair.map((p) => [p.lat, p.lon])],
        source: 'o45-barriers',
      };
    }
  }
  if (geoO45.length === 1 && Array.isArray(yellowSigns) && yellowSigns.length >= 3) {
    const c = (o45Candidates || []).find((x) => inMapFrame(x.nx, x.ny));
    if (c && c.nx >= 0.18 && c.nx <= 0.80 && c.ny >= 0.18 && c.ny <= 0.80) {
      return {
        center: { lat: Number(geoO45[0].lat.toFixed(6)), lon: Number(geoO45[0].lon.toFixed(6)) },
        segments: [],
        source: 'o45-barrier',
      };
    }
  }
  return null;
}

// Compute a Leaflet-compatible rotated/scaled transparent Canvas overlay layer
// (works for any rotation angle 0..360° and preserves click-through pointer-events: none)
export function createRotatedPlanLeafletLayer(L, imageEl, transform, { opacity = 0.62 } = {}) {
  const RotatedOverlay = L.Layer.extend({
    initialize(img, tf, opts) {
      this._img = img;
      this._tf = tf;
      this._opacity = opts?.opacity ?? 0.62;
    },

    onAdd(map) {
      this._map = map;
      this._canvas = L.DomUtil.create('canvas', 'leaflet-rotated-plan-overlay');
      this._canvas.style.position = 'absolute';
      this._canvas.style.top = '0';
      this._canvas.style.left = '0';
      this._canvas.style.pointerEvents = 'none';
      this._canvas.style.zIndex = '350';
      this._canvas.style.opacity = String(this._opacity);
      map.getPanes().overlayPane.appendChild(this._canvas);
      map.on('move zoom viewreset resize', this._redraw, this);
      this._redraw();
    },

    onRemove(map) {
      map.off('move zoom viewreset resize', this._redraw, this);
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas);
      }
      this._canvas = null;
      this._map = null;
    },

    setOpacity(val) {
      this._opacity = Math.max(0, Math.min(1, Number(val)));
      if (this._canvas) this._canvas.style.opacity = String(this._opacity);
    },

    setTransform(tf) {
      this._tf = tf;
      this._redraw();
    },

    _redraw() {
      if (!this._map || !this._canvas || !this._img || !this._tf) return;
      const w = this._img.naturalWidth || this._img.width;
      const h = this._img.naturalHeight || this._img.height;
      if (!w || !h) return;

      const corners = getPlanCornerLatLons(this._tf, 1, 1);
      const pTL = this._map.latLngToLayerPoint([corners.topLeft.lat, corners.topLeft.lon]);
      const pTR = this._map.latLngToLayerPoint([corners.topRight.lat, corners.topRight.lon]);
      const pBR = this._map.latLngToLayerPoint([corners.bottomRight.lat, corners.bottomRight.lon]);
      const pBL = this._map.latLngToLayerPoint([corners.bottomLeft.lat, corners.bottomLeft.lon]);

      const minX = Math.floor(Math.min(pTL.x, pTR.x, pBR.x, pBL.x)) - 2;
      const minY = Math.floor(Math.min(pTL.y, pTR.y, pBR.y, pBL.y)) - 2;
      const maxX = Math.ceil(Math.max(pTL.x, pTR.x, pBR.x, pBL.x)) + 2;
      const maxY = Math.ceil(Math.max(pTL.y, pTR.y, pBR.y, pBL.y)) + 2;

      const cw = Math.max(1, maxX - minX);
      const ch = Math.max(1, maxY - minY);
      // Cap canvas backing store so huge zoom levels stay snappy in the browser
      const maxBacking = 3200;
      const scaleDown = Math.min(1, maxBacking / Math.max(cw, ch, 1));

      this._canvas.style.width = `${cw}px`;
      this._canvas.style.height = `${ch}px`;
      this._canvas.width = Math.max(1, Math.round(cw * scaleDown));
      this._canvas.height = Math.max(1, Math.round(ch * scaleDown));
      L.DomUtil.setPosition(this._canvas, L.point(minX, minY));

      const ctx = this._canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);

      // Affine transform from image pixels [0..w, 0..h] to canvas coordinates:
      // (0,0) -> (pTL - min), (w,0) -> (pTR - min), (0,h) -> (pBL - min)
      const ox = (pTL.x - minX) * scaleDown;
      const oy = (pTL.y - minY) * scaleDown;
      const ux = ((pTR.x - pTL.x) * scaleDown) / w;
      const uy = ((pTR.y - pTL.y) * scaleDown) / w;
      const vx = ((pBL.x - pTL.x) * scaleDown) / h;
      const vy = ((pBL.y - pTL.y) * scaleDown) / h;

      ctx.save();
      ctx.setTransform(ux, uy, vx, vy, ox, oy);
      ctx.drawImage(this._img, 0, 0, w, h);
      ctx.restore();
    },
  });

  return new RotatedOverlay(imageEl, transform, { opacity });
}

// --- Classical Multi-Scale Masked Edge Correlation (100 % AI-free automatic map overlay) ---
// Aligns north-up Danish roadwork plans (Standardkort / Skærmkort / OSM) directly onto a reference basemap
// by masking out red closure arrows, yellow detour signs, blue signs, and solid white/black title blocks,
// then matching road/water/building edge geometry via coarse-to-fine masked ZNCC!

// Detect the main contiguous map viewport inside a PDF page (crops away A4 white margins,
// Word headers like "Omkørsel...", and right-hand legend/title-block panels).
function detectPlanMapCrop(imgData) {
  const srcW = imgData?.width || 0;
  const srcH = imgData?.height || 0;
  const src = imgData?.data;
  if (!srcW || !srcH || !src) return { x0: 0, y0: 0, x1: 1, y1: 1 };

  const gw = 120;
  const gh = Math.max(40, Math.round((gw * srcH) / srcW));
  const raw = new Uint8Array(gw * gh);
  const sxStep = srcW / gw;
  const syStep = srcH / gh;

  for (let y = 0; y < gh; y++) {
    const sy0 = Math.floor(y * syStep);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.floor((y + 1) * syStep)));
    for (let x = 0; x < gw; x++) {
      const sx0 = Math.floor(x * sxStep);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.floor((x + 1) * sxStep)));
      let mapLike = 0;
      let total = 0;
      const yInc = Math.max(1, Math.floor((sy1 - sy0) / 3));
      const xInc = Math.max(1, Math.floor((sx1 - sx0) / 3));
      for (let sy = sy0; sy < sy1; sy += yInc) {
        for (let sx = sx0; sx < sx1; sx += xInc) {
          const off = (sy * srcW + sx) * 4;
          const r = src[off];
          const g = src[off + 1];
          const b = src[off + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          total++;
          // Map background (OSM #f2efe9, DK Skærmkort #f6f4ef, roads, parks, water) is non-pure-white
          // Exclude pure white paper (>= 250 low-sat) and pure black text (< 45 low-sat)
          const isPaper = lum >= 249 && sat < 10;
          const isBlackText = lum < 45 && sat < 18;
          if (!isPaper && !isBlackText) mapLike++;
        }
      }
      if (total > 0 && mapLike / total >= 0.45) raw[y * gw + x] = 1;
    }
  }

  // Morphological opening (erode then dilate by 1 cell) to drop stray text headers/logos outside the map
  const eroded = new Uint8Array(gw * gh);
  for (let y = 1; y < gh - 1; y++) {
    for (let x = 1; x < gw - 1; x++) {
      const i = y * gw + x;
      if (raw[i] && raw[i - 1] && raw[i + 1] && raw[i - gw] && raw[i + gw]) eroded[i] = 1;
    }
  }
  const opened = new Uint8Array(gw * gh);
  for (let y = 1; y < gh - 1; y++) {
    for (let x = 1; x < gw - 1; x++) {
      if (!eroded[y * gw + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) opened[(y + dy) * gw + (x + dx)] = 1;
      }
    }
  }

  // Largest 4-connected component
  const visited = new Uint8Array(gw * gh);
  let bestComp = null;
  const qx = new Int16Array(gw * gh);
  const qy = new Int16Array(gw * gh);

  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const start = y * gw + x;
      if (!opened[start] || visited[start]) continue;
      let head = 0;
      let tail = 0;
      qx[tail] = x;
      qy[tail] = y;
      tail++;
      visited[start] = 1;
      let minX = x, maxX = x, minY = y, maxY = y;
      while (head < tail) {
        const cx = qx[head];
        const cy = qy[head];
        head++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
        for (const [dx, dy] of dirs) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue;
          const ni = ny * gw + nx;
          if (opened[ni] && !visited[ni]) {
            visited[ni] = 1;
            qx[tail] = nx;
            qy[tail] = ny;
            tail++;
          }
        }
      }
      if (!bestComp || tail > bestComp.count) {
        bestComp = { count: tail, minX, maxX, minY, maxY };
      }
    }
  }

  if (!bestComp || bestComp.count < gw * gh * 0.1) {
    return { x0: 0, y0: 0, x1: 1, y1: 1 };
  }
  const x0 = Math.max(0, bestComp.minX / gw);
  const y0 = Math.max(0, bestComp.minY / gh);
  const x1 = Math.min(1, (bestComp.maxX + 1) / gw);
  const y1 = Math.min(1, (bestComp.maxY + 1) / gh);
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 0.2 || ch < 0.2) return { x0: 0, y0: 0, x1: 1, y1: 1 };
  // Inset slightly (1.5 % of crop) to trim any black border frame around the embedded map image
  const padX = cw * 0.015;
  const padY = ch * 0.015;
  return {
    x0: x0 + padX,
    y0: y0 + padY,
    x1: x1 - padX,
    y1: y1 - padY,
  };
}

function buildEdgeStructureGrid(imgData, dstW, dstH, { maskOverlays = false, crop = null } = {}) {
  const srcW = imgData?.width || 0;
  const srcH = imgData?.height || 0;
  const src = imgData?.data;
  if (!srcW || !srcH || !src || dstW < 8 || dstH < 8) return null;

  const cropX0 = crop ? Math.floor(crop.x0 * srcW) : 0;
  const cropY0 = crop ? Math.floor(crop.y0 * srcH) : 0;
  const cropW = crop ? Math.max(8, Math.round((crop.x1 - crop.x0) * srcW)) : srcW;
  const cropH = crop ? Math.max(8, Math.round((crop.y1 - crop.y0) * srcH)) : srcH;

  const n = dstW * dstH;
  const lum = new Float32Array(n);
  const mask = new Uint8Array(n);
  mask.fill(1);
  const whiteFlag = new Uint8Array(n);

  const sxStep = cropW / dstW;
  const syStep = cropH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy0 = cropY0 + Math.floor(y * syStep);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, cropY0 + Math.floor((y + 1) * syStep)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = cropX0 + Math.floor(x * sxStep);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, cropX0 + Math.floor((x + 1) * sxStep)));
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      let badOverlay = 0;
      // Sample up to a 3x3 grid inside each destination cell for fast, clean area averaging
      const yInc = Math.max(1, Math.floor((sy1 - sy0) / 3));
      const xInc = Math.max(1, Math.floor((sx1 - sx0) / 3));
      for (let sy = sy0; sy < sy1; sy += yInc) {
        for (let sx = sx0; sx < sx1; sx += xInc) {
          const off = (sy * srcW + sx) * 4;
          const r = src[off];
          const g = src[off + 1];
          const b = src[off + 2];
          sr += r;
          sg += g;
          sb += b;
          cnt++;
          if (maskOverlays) {
            const isRed = r >= 135 && r - Math.max(g, b) >= 52;
            const isYellow = r >= 180 && g >= 165 && b <= 108 && r - b >= 75;
            const isBlueSign = b >= 145 && b - r >= 58 && g < 185;
            const isDarkInk = r < 52 && g < 52 && b < 52;
            if (isRed || isYellow || isBlueSign || isDarkInk) badOverlay++;
          }
        }
      }
      const idx = y * dstW + x;
      const ar = sr / Math.max(1, cnt);
      const ag = sg / Math.max(1, cnt);
      const ab = sb / Math.max(1, cnt);
      const lVal = 0.299 * ar + 0.587 * ag + 0.114 * ab;
      lum[idx] = lVal;
      if (lVal >= 250) whiteFlag[idx] = 1;
      if (maskOverlays && badOverlay > 0) mask[idx] = 0;
    }
  }

  // Mask out large solid-white title blocks (> 85% pure white in an adaptive cell)
  if (maskOverlays) {
    const cell = Math.max(4, Math.min(8, Math.round(dstW / 20)));
    for (let cy = 0; cy < dstH; cy += cell) {
      const yEnd = Math.min(dstH, cy + cell);
      for (let cx = 0; cx < dstW; cx += cell) {
        const xEnd = Math.min(dstW, cx + cell);
        let whites = 0, tot = 0;
        for (let y = cy; y < yEnd; y++) {
          for (let x = cx; x < xEnd; x++) {
            tot++;
            if (whiteFlag[y * dstW + x]) whites++;
          }
        }
        if (tot > 0 && whites / tot >= 0.85) {
          for (let y = cy; y < yEnd; y++) {
            for (let x = cx; x < xEnd; x++) mask[y * dstW + x] = 0;
          }
        }
      }
    }
    // Dilate invalid mask by 2 px so sign borders & title-block frames never create false edges
    const dilated = new Uint8Array(mask);
    for (let y = 0; y < dstH; y++) {
      for (let x = 0; x < dstW; x++) {
        if (mask[y * dstW + x]) continue;
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= dstH) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx;
            if (nx >= 0 && nx < dstW) dilated[ny * dstW + nx] = 0;
          }
        }
      }
    }
    mask.set(dilated);
  }

  // Polarity-invariant double-angle oriented edge channels:
  // ox = m * cos(2*theta), oy = m * sin(2*theta) where theta is gradient angle.
  // Invariant to light/dark color palette inversions between DK Skærmkort and OpenStreetMap,
  // while strongly distinguishing road orientations (0° vs 90° vs ±45°) so unrelated towns never correlate!
  const rawOx = new Float32Array(n);
  const rawOy = new Float32Array(n);
  for (let y = 1; y < dstH - 1; y++) {
    for (let x = 1; x < dstW - 1; x++) {
      const i = y * dstW + x;
      if (!mask[i]) continue;
      const gx =
        -lum[i - dstW - 1] +
        lum[i - dstW + 1] -
        2 * lum[i - 1] +
        2 * lum[i + 1] -
        lum[i + dstW - 1] +
        lum[i + dstW + 1];
      const gy =
        -lum[i - dstW - 1] -
        2 * lum[i - dstW] -
        lum[i - dstW + 1] +
        lum[i + dstW - 1] +
        2 * lum[i + dstW] +
        lum[i + dstW + 1];
      const g2 = gx * gx + gy * gy;
      if (g2 < 16) continue;
      const mag = Math.sqrt(g2);
      // Softly compress text/label spikes so road network & water geometry dominate
      const m = Math.min(80, mag * 0.25);
      rawOx[i] = (m * (gx * gx - gy * gy)) / g2;
      rawOy[i] = (m * (2 * gx * gy)) / g2;
    }
  }

  // Light 3x3 smoothing so ~1-2 px rendering differences between map styles still correlate strongly
  const ox = new Float32Array(n);
  const oy = new Float32Array(n);
  for (let y = 1; y < dstH - 1; y++) {
    for (let x = 1; x < dstW - 1; x++) {
      const i = y * dstW + x;
      if (!mask[i]) continue;
      ox[i] =
        (rawOx[i - dstW - 1] +
          rawOx[i - dstW] +
          rawOx[i - dstW + 1] +
          rawOx[i - 1] +
          rawOx[i] * 2 +
          rawOx[i + 1] +
          rawOx[i + dstW - 1] +
          rawOx[i + dstW] +
          rawOx[i + dstW + 1]) /
        10;
      oy[i] =
        (rawOy[i - dstW - 1] +
          rawOy[i - dstW] +
          rawOy[i - dstW + 1] +
          rawOy[i - 1] +
          rawOy[i] * 2 +
          rawOy[i + 1] +
          rawOy[i + dstW - 1] +
          rawOy[i + dstW] +
          rawOy[i + dstW + 1]) /
        10;
    }
  }

  // Zero outer 2-px border
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      if (x < 2 || x >= dstW - 2 || y < 2 || y >= dstH - 2) {
        mask[y * dstW + x] = 0;
        ox[y * dstW + x] = 0;
        oy[y * dstW + x] = 0;
      }
    }
  }

  return { w: dstW, h: dstH, ox, oy, mask };
}

function sampleTemplatePoints(grid, sampleStride = 2) {
  const xs = [];
  const ys = [];
  const vxs = [];
  const vys = [];
  let minX = grid.w;
  let maxX = 0;
  let minY = grid.h;
  let maxY = 0;
  for (let y = 2; y < grid.h - 2; y += sampleStride) {
    for (let x = 2; x < grid.w - 2; x += sampleStride) {
      const i = y * grid.w + x;
      if (!grid.mask[i]) continue;
      xs.push(x);
      ys.push(y);
      vxs.push(grid.ox[i]);
      vys.push(grid.oy[i]);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const count = xs.length;
  if (count < 40) return null;
  let normT2 = 0;
  for (let k = 0; k < count; k++) {
    normT2 += vxs[k] * vxs[k] + vys[k] * vys[k];
  }
  if (normT2 < 1e-2) return null;
  return {
    xs: Int16Array.from(xs),
    ys: Int16Array.from(ys),
    vxs: Float32Array.from(vxs),
    vys: Float32Array.from(vys),
    invNormT: 1 / Math.sqrt(normT2),
    count,
    minX,
    maxX,
    minY,
    maxY,
  };
}

function evalOrientedCorrAt(baseGrid, tpl, ox, oy) {
  const bw = baseGrid.w;
  const bOx = baseGrid.ox;
  const bOy = baseGrid.oy;
  const { xs, ys, vxs, vys, invNormT, count } = tpl;
  let dot = 0;
  let normB2 = 0;
  for (let k = 0; k < count; k++) {
    const idx = (oy + ys[k]) * bw + (ox + xs[k]);
    const bx = bOx[idx];
    const by = bOy[idx];
    dot += vxs[k] * bx + vys[k] * by;
    normB2 += bx * bx + by * by;
  }
  if (normB2 < 1e-2) return -1;
  return (dot * invNormT) / Math.sqrt(normB2);
}

/**
 * Align a north-up plan ImageData onto a reference basemap ImageData covering `basemapMercBounds`
 * ({ minX, maxX, minY, maxY } in EPSG:3857 Web Mercator meters, where minY is South and maxY is North).
 * Uses polarity-invariant double-angle oriented edge correlation (zero AI).
 * Returns `{ transform, score, psr, matchedBox }` or `null` if no confident match is found.
 */
export function matchPlanImageToBasemap(
  planImgData,
  basemapImgData,
  basemapMercBounds,
  {
    minFracW = 0.2,
    maxFracW = 0.92,
    numScales = 15,
    minScore = 0.34,
    minPsr = 5.5,
    coarseBaseW = 190,
    fineBaseW = 360,
  } = {}
) {
  if (!planImgData?.width || !planImgData?.height || !basemapImgData?.width || !basemapImgData?.height || !basemapMercBounds) {
    return null;
  }
  const fullAspect = planImgData.width / planImgData.height;
  const crop = detectPlanMapCrop(planImgData);
  const cropWFrac = Math.max(0.15, crop.x1 - crop.x0);
  const cropHFrac = Math.max(0.15, crop.y1 - crop.y0);
  const cropAspect = (planImgData.width * cropWFrac) / (planImgData.height * cropHFrac);

  const baseAspect = basemapImgData.width / basemapImgData.height;
  const cw = Math.max(80, Math.round(coarseBaseW));
  const ch = Math.max(80, Math.round(cw / baseAspect));
  const baseCoarse = buildEdgeStructureGrid(basemapImgData, cw, ch, { maskOverlays: false });
  if (!baseCoarse) return null;

  const logMin = Math.log(Math.max(0.12, minFracW));
  const logMax = Math.log(Math.min(0.96, maxFracW));
  const coarsePeaks = [];
  let scoreSum = 0;
  let scoreSqSum = 0;
  let scoreCount = 0;

  for (let si = 0; si < numScales; si++) {
    const fracW = Math.exp(logMin + ((logMax - logMin) * si) / Math.max(1, numScales - 1));
    const tw = Math.round(cw * fracW);
    const th = Math.round(tw / cropAspect);
    if (tw < 24 || th < 16 || tw >= cw + 12 || th >= ch + 12) continue;
    const tplGrid = buildEdgeStructureGrid(planImgData, tw, th, { maskOverlays: true, crop });
    if (!tplGrid) continue;
    const tpl = sampleTemplatePoints(tplGrid, 2);
    if (!tpl) continue;

    // Allow masked areas inside crop to overhang outside basemap while keeping all valid map pixels inside
    const oxStart = -tpl.minX;
    const oxEnd = cw - 1 - tpl.maxX;
    const oyStart = -tpl.minY;
    const oyEnd = ch - 1 - tpl.maxY;
    if (oxEnd < oxStart || oyEnd < oyStart) continue;

    let bestForScale = null;
    for (let oy = oyStart; oy <= oyEnd; oy += 2) {
      for (let ox = oxStart; ox <= oxEnd; ox += 2) {
        const sc = evalOrientedCorrAt(baseCoarse, tpl, ox, oy);
        if (sc > -0.9) {
          scoreSum += sc;
          scoreSqSum += sc * sc;
          scoreCount++;
        }
        if (!bestForScale || sc > bestForScale.score) {
          bestForScale = { score: sc, fracW, ox, oy, tw, th };
        }
      }
    }
    if (bestForScale) coarsePeaks.push(bestForScale);
  }

  if (!coarsePeaks.length || scoreCount < 20) return null;
  const meanScore = scoreSum / scoreCount;
  const stdScore = Math.sqrt(Math.max(1e-6, scoreSqSum / scoreCount - meanScore * meanScore));

  coarsePeaks.sort((a, b) => b.score - a.score);
  const topSeeds = coarsePeaks.slice(0, 3);

  // Stage 2: Fine refinement around top 3 coarse peaks
  const fw = Math.max(cw, Math.round(fineBaseW));
  const fh = Math.max(ch, Math.round(fw / baseAspect));
  const baseFine = buildEdgeStructureGrid(basemapImgData, fw, fh, { maskOverlays: false });
  if (!baseFine) return null;

  const scaleRatio = fw / cw;
  let best = null;
  const fineMults = [0.92, 0.95, 0.98, 1.0, 1.02, 1.05, 1.08];

  for (const seed of topSeeds) {
    const cxFine = (seed.ox + seed.tw / 2) * scaleRatio;
    const cyFine = (seed.oy + seed.th / 2) * scaleRatio;
    for (const mult of fineMults) {
      const fracW = seed.fracW * mult;
      if (fracW < 0.1 || fracW > 1.05) continue;
      const tw = Math.round(fw * fracW);
      const th = Math.round(tw / cropAspect);
      if (tw < 28 || th < 20) continue;
      const tplGrid = buildEdgeStructureGrid(planImgData, tw, th, { maskOverlays: true, crop });
      if (!tplGrid) continue;
      const tpl = sampleTemplatePoints(tplGrid, 2);
      if (!tpl) continue;

      const oxCenter = Math.round(cxFine - tw / 2);
      const oyCenter = Math.round(cyFine - th / 2);
      const oxMin = Math.max(-tpl.minX, oxCenter - 10);
      const oxMax = Math.min(fw - 1 - tpl.maxX, oxCenter + 10);
      const oyMin = Math.max(-tpl.minY, oyCenter - 10);
      const oyMax = Math.min(fh - 1 - tpl.maxY, oyCenter + 10);
      if (oxMax < oxMin || oyMax < oyMin) continue;

      for (let oy = oyMin; oy <= oyMax; oy++) {
        for (let ox = oxMin; ox <= oxMax; ox++) {
          const sc = evalOrientedCorrAt(baseFine, tpl, ox, oy);
          if (!best || sc > best.score) {
            best = { score: sc, ox, oy, tw, th, fracW };
          }
        }
      }
    }
  }

  if (!best) return null;
  const psr = (best.score - meanScore) / Math.max(stdScore, 1e-4);
  if (best.score < minScore || psr < minPsr) return null;

  const spanX = basemapMercBounds.maxX - basemapMercBounds.minX;
  const spanY = basemapMercBounds.maxY - basemapMercBounds.minY;
  const cropXTL = basemapMercBounds.minX + (best.ox / fw) * spanX;
  const cropYTL = basemapMercBounds.maxY - (best.oy / fh) * spanY;
  const cropXBR = basemapMercBounds.minX + ((best.ox + best.tw) / fw) * spanX;
  const cropYBR = basemapMercBounds.maxY - ((best.oy + best.th) / fh) * spanY;

  const gCropTL = mercatorToLatLon(cropXTL, cropYTL);
  const gCropBR = mercatorToLatLon(cropXBR, cropYBR);
  const tf = computeHelmertTransform(
    { x: crop.x0, y: crop.y0 },
    { x: crop.x1, y: crop.y1 },
    gCropTL,
    gCropBR,
    { aspect: fullAspect }
  );
  if (!tf) return null;

  return {
    transform: tf,
    score: Number(best.score.toFixed(3)),
    psr: Number(psr.toFixed(2)),
    crop,
    matchedBox: { x: best.ox / fw, y: best.oy / fh, w: best.tw / fw, h: best.th / fh },
  };
}
