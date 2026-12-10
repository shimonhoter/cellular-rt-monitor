/* Terrain elevation (AWS Terrarium tiles, SRTM-based, ~30 m) + line-of-sight (viewshed) computation.
   The pure parts (viewshed, elevation sampling) take an elevation function so they can be unit-tested.
   LIMITATION: terrain only — buildings, trees and other clutter are not modelled. */
(function (root) {
  "use strict";
  var EARTH_R = 6371000, K_REFRACTION = 0.13;            // standard atmospheric refraction coefficient
  var TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

  /* ---------------------------- Web-Mercator helpers ---------------------------- */
  function worldPx(lat, lon, z) {
    var n = 256 * Math.pow(2, z), s = Math.sin(lat * Math.PI / 180);
    return { x: (lon + 180) / 360 * n, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n };
  }

  /* ------------------------------- DEM mosaic ------------------------------- */
  function Dem(z) { this.z = z; this.tiles = {}; this.pending = 0; }
  Dem.prototype.key = function (tx, ty) { return tx + "/" + ty; };
  Dem.prototype.loadTile = function (tx, ty) {
    var self = this, k = this.key(tx, ty);
    if (this.tiles[k]) return Promise.resolve();
    return new Promise(function (resolve) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () {
        try {
          var cv = document.createElement("canvas"); cv.width = cv.height = 256;
          var c = cv.getContext("2d", { willReadFrequently: true }); c.drawImage(img, 0, 0);
          var d = c.getImageData(0, 0, 256, 256).data, el = new Float32Array(256 * 256);
          for (var i = 0; i < 65536; i++) el[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
          self.tiles[k] = el;
        } catch (e) { self.tiles[k] = null; }
        resolve();
      };
      img.onerror = function () { self.tiles[k] = null; resolve(); };
      img.src = TILE_URL.replace("{z}", self.z).replace("{x}", tx).replace("{y}", ty);
    });
  };
  /** Loads every tile that covers the bounds. Returns a promise; onProgress(done,total). */
  Dem.prototype.load = function (b, onProgress) {
    var a = worldPx(b.north, b.west, this.z), c = worldPx(b.south, b.east, this.z), self = this, jobs = [];
    var tx0 = Math.floor(a.x / 256), tx1 = Math.floor(c.x / 256), ty0 = Math.floor(a.y / 256), ty1 = Math.floor(c.y / 256);
    var total = (tx1 - tx0 + 1) * (ty1 - ty0 + 1), done = 0;
    if (total > 120) return Promise.reject(new Error("האזור גדול מדי (" + total + " אריחי גובה)"));
    for (var x = tx0; x <= tx1; x++) for (var y = ty0; y <= ty1; y++) {
      jobs.push(this.loadTile(x, y).then(function () { done++; if (onProgress) onProgress(done, total); }));
    }
    return Promise.all(jobs).then(function () {
      var ok = 0; for (var x2 = tx0; x2 <= tx1; x2++) for (var y2 = ty0; y2 <= ty1; y2++) if (self.tiles[self.key(x2, y2)]) ok++;
      if (!ok) throw new Error("לא ניתן להוריד נתוני גובה (בדוק חיבור לאינטרנט)");
      return self;
    });
  };
  Dem.prototype.pix = function (ix, iy) {
    var tx = Math.floor(ix / 256), ty = Math.floor(iy / 256), t = this.tiles[this.key(tx, ty)];
    return t ? t[(iy - ty * 256) * 256 + (ix - tx * 256)] : NaN;
  };
  /** Bilinear elevation in metres above sea level (NaN where there is no data). */
  Dem.prototype.at = function (lat, lon) {
    var p = worldPx(lat, lon, this.z), fx = p.x - 0.5, fy = p.y - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    var a = this.pix(x0, y0), b = this.pix(x0 + 1, y0), c = this.pix(x0, y0 + 1), d = this.pix(x0 + 1, y0 + 1);
    if (isNaN(a) || isNaN(b) || isNaN(c) || isNaN(d)) { var v = [a, b, c, d].filter(function (q) { return !isNaN(q); }); return v.length ? v[0] : NaN; }
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };

  /* -------------------------------- viewshed -------------------------------- */
  /**
   * Radial-sweep viewshed. elev(lat,lon) -> metres ASL. Returns {nRays, nSteps, step, vis (Uint8Array nRays*nSteps), refElev,
   * visibleAt(lat,lon)}. A target at distance r is visible if the sight line from the observer (ground + hObs) to the target top
   * (ground + hTgt) clears every closer terrain sample, with earth curvature and standard refraction.
   */
  function viewshed(elev, ref, radius, hObs, hTgt, opts) {
    opts = opts || {};
    var step = Math.max(opts.minStep || 15, radius / (opts.maxSteps || 350)), nSteps = Math.max(2, Math.ceil(radius / step));
    var nRays = Math.min(opts.maxRays || 2048, Math.max(360, Math.ceil(2 * Math.PI * radius / step)));
    var kLat = 111320, kLon = 111320 * Math.cos(ref.lat * Math.PI / 180);
    var refElev = elev(ref.lat, ref.lon); if (isNaN(refElev)) refElev = 0;
    var h0 = refElev + hObs, vis = new Uint8Array(nRays * nSteps), curv = (1 - K_REFRACTION) / (2 * EARTH_R);
    for (var i = 0; i < nRays; i++) {
      var th = i / nRays * 2 * Math.PI, sn = Math.sin(th), cs = Math.cos(th), maxSlope = -1e9;
      for (var j = 0; j < nSteps; j++) {
        var r = (j + 1) * step, e = elev(ref.lat + r * cs / kLat, ref.lon + r * sn / kLon);
        if (isNaN(e)) { vis[i * nSteps + j] = 0; continue; }
        var zRel = e - r * r * curv - h0;                        // terrain height relative to the observer's horizontal plane
        var tgtSlope = (zRel + hTgt) / r;
        vis[i * nSteps + j] = tgtSlope >= maxSlope ? 1 : 0;
        var tSlope = zRel / r; if (tSlope > maxSlope) maxSlope = tSlope;
      }
    }
    return {
      nRays: nRays, nSteps: nSteps, step: step, vis: vis, refElev: refElev, radius: radius,
      visibleAt: function (lat, lon) {
        var dy = (lat - ref.lat) * kLat, dx = (lon - ref.lon) * kLon, r = Math.hypot(dx, dy);
        if (r > radius) return null;
        if (r < step) return true;
        var th = Math.atan2(dx, dy); if (th < 0) th += 2 * Math.PI;
        var ray = Math.round(th / (2 * Math.PI) * nRays) % nRays, st = Math.min(nSteps - 1, Math.max(0, Math.round(r / step) - 1));
        return vis[ray * nSteps + st] === 1;
      }
    };
  }

  /** Renders a viewshed to a canvas (green = line of sight, red = none, transparent outside the circle). */
  function renderViewshed(vs, ref, size) {
    size = size || 512;
    var cv = document.createElement("canvas"); cv.width = cv.height = size;
    var c = cv.getContext("2d"), img = c.createImageData(size, size), d = img.data, R = vs.radius, m = 2 * R / size;
    var kLat = 111320, kLon = 111320 * Math.cos(ref.lat * Math.PI / 180);
    for (var j = 0; j < size; j++) for (var i = 0; i < size; i++) {
      var dx = (i + 0.5 - size / 2) * m, dy = (size / 2 - (j + 0.5)) * m, r = Math.hypot(dx, dy), o = (j * size + i) * 4;
      if (r > R) { d[o + 3] = 0; continue; }
      var v = vs.visibleAt(ref.lat + dy / kLat, ref.lon + dx / kLon);
      if (v) { d[o] = 22; d[o + 1] = 190; d[o + 2] = 70; } else { d[o] = 225; d[o + 1] = 40; d[o + 2] = 40; }
      d[o + 3] = 255;
    }
    c.putImageData(img, 0, 0);
    return cv;
  }

  function boundsFor(ref, radius) {
    var dLat = radius / 111320, dLon = radius / (111320 * Math.cos(ref.lat * Math.PI / 180));
    return { south: ref.lat - dLat, north: ref.lat + dLat, west: ref.lon - dLon, east: ref.lon + dLon };
  }
  /** Picks a tile zoom that keeps the tile count reasonable (z13 ~ 16 m/px at Israel's latitude). */
  function zoomFor(radius) { return radius > 9000 ? 12 : 13; }

  /**
   * Point-to-point path profile (e.g. between two antennas).
   * A, B: {lat,lon}; hA, hB: antenna heights above ground (m); fGHz: frequency for the Fresnel zone; k: effective-earth-radius factor.
   * Returns samples (distance, terrain, apparent terrain incl. earth bulge, line of sight height, first Fresnel radius, clearance)
   * and a verdict: "clear" (line of sight and >= 60% of the first Fresnel zone free), "marginal" (line of sight, Fresnel partly
   * obstructed) or "blocked".
   */
  function profile(elev, A, B, hA, hB, fGHz, k, opts) {
    opts = opts || {}; k = k || 4 / 3; fGHz = fGHz || 2.1;
    var kLat = 111320, midLat = (A.lat + B.lat) / 2, kLon = 111320 * Math.cos(midLat * Math.PI / 180);
    var dx = (B.lon - A.lon) * kLon, dy = (B.lat - A.lat) * kLat, D = Math.hypot(dx, dy);
    var step = Math.max(opts.minStep || 10, D / (opts.maxSamples || 800)), n = Math.max(2, Math.ceil(D / step));
    var eA = elev(A.lat, A.lon), eB = elev(B.lat, B.lon);
    var zA = eA + hA, zB = eB + hB, Reff = EARTH_R * k, samples = [];
    var minClear = Infinity, minIdx = -1, minRatio = Infinity, ratioIdx = -1;
    for (var i = 0; i <= n; i++) {
      var t = i / n, d = t * D, lat = A.lat + (B.lat - A.lat) * t, lon = A.lon + (B.lon - A.lon) * t;
      var e = i === 0 ? eA : i === n ? eB : elev(lat, lon);
      if (isNaN(e)) e = i > 0 ? samples[i - 1].terrain : 0;
      var bulge = d * (D - d) / (2 * Reff), los = zA + (zB - zA) * t;
      var f1 = (i === 0 || i === n) ? 0 : 17.32 * Math.sqrt((d / 1000) * ((D - d) / 1000) / (fGHz * (D / 1000)));
      var clear = los - (e + bulge);
      samples.push({ d: d, lat: lat, lon: lon, terrain: e, apparent: e + bulge, los: los, f1: f1, clearance: clear });
      if (i > 0 && i < n) {
        if (clear < minClear) { minClear = clear; minIdx = i; }
        var ratio = f1 > 0 ? clear / f1 : Infinity;
        if (ratio < minRatio) { minRatio = ratio; ratioIdx = i; }
      }
    }
    if (minIdx < 0) { minClear = Math.min(zA - (eA), zB - eB); minIdx = 0; minRatio = Infinity; ratioIdx = 0; }
    var verdict = minClear < 0 ? "blocked" : (minRatio < 0.6 ? "marginal" : "clear");
    return { samples: samples, distance: D, eA: eA, eB: eB, zA: zA, zB: zB, minClear: minClear, worst: samples[minIdx], minRatio: minRatio, fresnelWorst: samples[ratioIdx],
      verdict: verdict, fGHz: fGHz, k: k, step: step };
  }

  /* ------------------------------ link budget ------------------------------ */
  /** ITU-R P.526 knife-edge diffraction loss J(v) in dB (0 below v = -0.78). */
  function knifeEdge(v) { return v > -0.78 ? 6.9 + 20 * Math.log10(Math.sqrt((v - 0.1) * (v - 0.1) + 1) + v - 0.1) : 0; }

  /**
   * Path loss and expected received power for a profile() result.
   * Loss = free-space path loss + diffraction loss. Diffraction uses the Bullington method: the terrain tangents seen from both
   * ends are replaced by ONE equivalent knife edge (ITU-R P.526). Terrain only — no buildings/trees, rain or multipath.
   * p: {ptx (dBm), gtx, grx (dBi), loss (dB cables/other), sens (dBm receiver sensitivity)}.
   */
  function linkBudget(r, p) {
    var D = r.distance, S = r.samples, fMHz = r.fGHz * 1000, dKm = D / 1000;
    var fspl = 32.44 + 20 * Math.log10(Math.max(dKm, 0.001)) + 20 * Math.log10(fMHz);
    var lambda = 299.792458 / fMHz;                                      // metres
    var sA = -Infinity, sB = -Infinity, i;
    for (i = 1; i < S.length - 1; i++) {
      sA = Math.max(sA, (S[i].apparent - r.zA) / S[i].d);
      sB = Math.max(sB, (S[i].apparent - r.zB) / (D - S[i].d));
    }
    var nu = -Infinity, dEdge = D / 2, hEdge = 0, diff = 0;
    // clear paths (tangents do not converge): the strongest single "edge" is the point with the least clearance
    var nuMax = -Infinity, iMax = -1;
    for (i = 1; i < S.length - 1; i++) {
      var v = -S[i].clearance * Math.sqrt(2 * D / (lambda * S[i].d * (D - S[i].d)));
      if (v > nuMax) { nuMax = v; iMax = i; }
    }
    if (!(sA > -Infinity && sA + sB > 0) && iMax > 0) { nu = nuMax; dEdge = S[iMax].d; hEdge = -S[iMax].clearance; diff = Math.max(0, knifeEdge(nu)); }
    if (sA > -Infinity && sA + sB > 0) {
      dEdge = (r.zB - r.zA + sB * D) / (sA + sB);
      dEdge = Math.max(1, Math.min(D - 1, dEdge));
      hEdge = r.zA + sA * dEdge - (r.zA + (r.zB - r.zA) * dEdge / D);   // equivalent edge height above the direct line
      nu = hEdge * Math.sqrt(2 * D / (lambda * dEdge * (D - dEdge)));
      diff = Math.max(0, knifeEdge(nu));
    }
    var total = fspl + diff, eirp = p.ptx + p.gtx - p.loss;
    var rx = eirp + p.grx - total;
    return { fspl: fspl, diffraction: diff, nu: nu, edgeDist: dEdge, edgeHeight: hEdge, total: total, eirp: eirp, rx: rx, margin: rx - p.sens, sens: p.sens };
  }

  var api = { linkBudget: linkBudget, knifeEdge: knifeEdge, profile: profile, Dem: Dem, viewshed: viewshed, renderViewshed: renderViewshed, boundsFor: boundsFor, zoomFor: zoomFor, worldPx: worldPx };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.RtTerrain = api;
})(typeof window !== "undefined" ? window : this);
