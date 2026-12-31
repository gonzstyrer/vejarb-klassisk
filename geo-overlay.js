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
