/* Expected-signal model (RSRP / RSSI / RSRQ) per provider, built from the accumulated modem observations that were linked
   to physical stations (RtAssoc). Pure functions — no DOM — so they can be tested in node.

   Model:  RSRP(d) = a + b*log10(d)  per station layer. Layers with a reliable fit (several locations, plausible slope,
   confidence >= 35%) use their own (a,b); every other station of that provider uses the provider's median fit, or a generic
   urban default when nothing has been measured. At a point the expected RSRP is that of the best (strongest) station.
   RSSI and RSRQ are derived from RSRP with a regression learned from the same observations (typical defaults otherwise). */
(function (root) {
  "use strict";
  var DEFAULT_A = 0, DEFAULT_B = -35;                       // RSRP(100 m) = -70 dBm, RSRP(1 km) = -105 dBm
  var PLMN_COMPANY = { "425-01": "PHI", "425-02": "סלקום", "425-03": "פלאפון", "425-07": "PHI", "425-08": "סלקום", "425-19": "PHI" };

  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  function median(a) { var s = a.slice().sort(function (x, y) { return x - y; }); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; }

  function fitLine(xs, ys, ws) {
    var sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, i;
    for (i = 0; i < xs.length; i++) { var w = ws ? ws[i] : 1; sw += w; sx += w * xs[i]; sy += w * ys[i]; sxx += w * xs[i] * xs[i]; sxy += w * xs[i] * ys[i]; }
    var mx = sx / sw, my = sy / sw, vx = sxx / sw - mx * mx;
    if (!(vx > 1e-6)) return null;
    var b = (sxy / sw - mx * my) / vx;
    return { a: my - b * mx, b: b, n: xs.length };
  }

  /** Observation rows -> regression of a derived metric (rssi/rsrq) on RSRP for one provider. */
  function derivedFit(obsRows, plmnOk, sumIdx, nIdx) {
    var xs = [], ys = [], ws = [];
    obsRows.forEach(function (r) {
      if (!plmnOk(r[1]) || !r[nIdx] || r[8] < 1) return;
      xs.push(r[11] / r[8]); ys.push(r[sumIdx] / r[nIdx]); ws.push(Math.sqrt(r[nIdx]));
    });
    if (xs.length < 8) return null;
    var f = fitLine(xs, ys, ws);
    return f && isFinite(f.a) && isFinite(f.b) ? f : null;
  }

  /**
   * assoc: result of RtAssoc.associate; ant: antenna data; ci: company index in ant.companies; obsRows: raw observation rows.
   * Returns {stations: [{idx,lat,lon,a,b,measured}], rssi, rsrq, basis}.
   */
  function buildModel(assoc, ant, ci, obsRows) {
    var li = {}; ant.fields.forEach(function (f, i) { li[f] = i; });
    var name = ant.companies[ci] || "";
    var plmnOk = function (plmn) { var n = PLMN_COMPANY[plmn]; return !!n && name.indexOf(n) === 0; };
    var groups = (assoc && assoc.groups ? assoc.groups : []).filter(function (g) { return g.best && plmnOk(g.plmn); });
    var reliable = groups.filter(function (g) {
      var e = g.best.ev; return e.spreadOk && e.slope <= -12 && e.slope >= -60 && g.best.conf.pct >= 35;
    });
    var byStation = {};
    reliable.forEach(function (g) { (byStation[g.best.idx] = byStation[g.best.idx] || []).push({ a: g.best.ev.icpt, b: g.best.ev.slope }); });
    var a0 = DEFAULT_A, b0 = DEFAULT_B, providerFit = false;
    if (reliable.length) { a0 = median(reliable.map(function (g) { return g.best.ev.icpt; })); b0 = median(reliable.map(function (g) { return g.best.ev.slope; })); providerFit = true; }
    var stations = [];
    for (var i = 0; i < ant.rows.length; i++) {
      var r = ant.rows[i]; if (r[li.company] !== ci) continue;
      var fits = byStation[i];
      if (fits) fits.forEach(function (f) { stations.push({ idx: i, lat: r[0], lon: r[1], a: f.a, b: f.b, measured: true }); });
      else stations.push({ idx: i, lat: r[0], lon: r[1], a: a0, b: b0, measured: false });
    }
    var rssi = derivedFit(obsRows || [], plmnOk, 18, 19), rsrq = derivedFit(obsRows || [], plmnOk, 14, 15);
    return {
      ci: ci, provider: name, stations: stations, rssi: rssi, rsrq: rsrq,
      basis: { layers: reliable.length, stationsMeasured: Object.keys(byStation).length, groups: groups.length, providerFit: providerFit, a0: a0, b0: b0,
        rssiFit: !!rssi, rsrqFit: !!rsrq }
    };
  }

  function rsrpFrom(st, d) { return Math.min(-45, st.a + st.b * Math.log10(Math.max(d, 20))); }
  function rssiFromRsrp(m, rsrp) { return Math.min(-30, m.rssi ? m.rssi.a + m.rssi.b * rsrp : rsrp + 24); }
  function rsrqFromRsrp(m, rsrp) { return clamp(m.rsrq ? m.rsrq.a + m.rsrq.b * rsrp : -6 + (rsrp + 70) * 0.12, -20, -3); }

  /** Expected values at a point: best station by predicted RSRP. stationsNear: optional pre-filtered station list. */
  function predictAt(m, lat, lon, stationsNear) {
    var list = stationsNear || m.stations, kLat = 111320, kLon = 111320 * Math.cos(lat * Math.PI / 180), best = -999, bs = null, bd = 0;
    for (var i = 0; i < list.length; i++) {
      var s = list[i], dy = (s.lat - lat) * kLat, dx = (s.lon - lon) * kLon, d = Math.sqrt(dx * dx + dy * dy), v = rsrpFrom(s, d);
      if (v > best) { best = v; bs = s; bd = d; }
    }
    if (!bs) return null;
    return { rsrp: best, rssi: rssiFromRsrp(m, best), rsrq: rsrqFromRsrp(m, best), station: bs, dist: bd };
  }

  /* colour ramps: value -> [r,g,b] */
  var RAMPS = {
    rsrp: { min: -140, max: -60, unit: "dBm", stops: [[-140, [60, 20, 110]], [-120, [200, 30, 40]], [-105, [245, 130, 30]], [-90, [245, 220, 40]], [-75, [120, 200, 60]], [-60, [20, 160, 70]]] },
    rssi: { min: -110, max: -40, unit: "dBm", stops: [[-110, [60, 20, 110]], [-95, [200, 30, 40]], [-80, [245, 130, 30]], [-65, [245, 220, 40]], [-52, [120, 200, 60]], [-40, [20, 160, 70]]] },
    rsrq: { min: -20, max: -3, unit: "dB", stops: [[-20, [60, 20, 110]], [-16, [200, 30, 40]], [-12, [245, 130, 30]], [-9, [245, 220, 40]], [-6, [120, 200, 60]], [-3, [20, 160, 70]]] }
  };
  function colorFor(param, v) {
    var st = RAMPS[param].stops;
    if (v <= st[0][0]) return st[0][1];
    for (var i = 1; i < st.length; i++) if (v <= st[i][0]) {
      var t = (v - st[i - 1][0]) / (st[i][0] - st[i - 1][0]), a = st[i - 1][1], b = st[i][1];
      return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
    }
    return st[st.length - 1][1];
  }

  var api = { buildModel: buildModel, predictAt: predictAt, colorFor: colorFor, RAMPS: RAMPS, fitLine: fitLine, rsrpFrom: rsrpFrom, DEFAULT_A: DEFAULT_A, DEFAULT_B: DEFAULT_B };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.RtHeat = api;
})(typeof window !== "undefined" ? window : this);
