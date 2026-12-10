/* Map tools: line-of-sight (LOS) layer and expected-signal heatmap. Glue between the UI panels, rt-terrain.js and rt-heat.js. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
  var f1 = function (v) { return typeof v === "number" && isFinite(v) ? (Math.round(v * 10) / 10).toFixed(1) : "—"; };
  var map = null, attached = false, tool = null;

  var los = { ref: null, refMarker: null, overlay: null, vs: null, dem: null, picking: false, busy: false, hObs: 2, hTgt: 1.5, radius: 3000 };
  var heat = { overlay: null, model: null, modelKey: "", param: "rsrp", ci: 0, timer: null, assocRef: null };

  function toast(t, m, kind) { if (typeof showToast === "function") showToast(t, m, kind); }
  function copy(text) {
    if (window.rtCopyText) window.rtCopyText(text);
  }
  function openCopyPopup(ll, lines) {
    var html = '<div dir="rtl" style="font:12px/1.5 sans-serif;min-width:200px;max-width:250px">' +
      lines.map(function (l) { return "<div>" + esc(l) + "</div>"; }).join("") +
      '<div style="margin-top:4px"><button type="button" class="rt-copy" style="padding:1px 8px;border:1px solid #94a3b8;border-radius:5px;background:#f1f5f9;font-size:11px">📋 העתק</button></div></div>';
    var pop = L.popup({ maxWidth: 260, closeOnClick: false, autoClose: true }).setLatLng(ll).setContent(html).openOn(map);
    var el = pop.getElement();
    if (el) {
      var b = el.querySelector(".rt-copy");
      if (b) b.addEventListener("click", function (ev) { ev.stopPropagation(); copy(lines.join("\n")); b.textContent = "✔ הועתק"; });
    }
  }

  /* ------------------------------ activation ------------------------------ */
  function setBtn(id, on) {
    var b = $(id); if (!b) return;
    b.className = "px-2 py-1 rounded font-bold border " + (on ? "bg-indigo-600 text-white border-indigo-400" : "bg-slate-800 text-slate-300 border-slate-700");
  }
  function activate(name) {
    if (!map) return;
    var next = tool === name ? null : name;
    // leaving a tool hides its layer; entering shows it again
    if (tool === "los" && los.overlay) map.removeLayer(los.overlay);
    if (tool === "heat" && heat.overlay) map.removeLayer(heat.overlay);
    if (map.closePopup) map.closePopup();
    tool = next;
    setBtn("rt-tool-los", tool === "los"); setBtn("rt-tool-heat", tool === "heat");
    $("rt-panel-los").classList.toggle("hidden", tool !== "los");
    $("rt-panel-heat").classList.toggle("hidden", tool !== "heat");
    los.picking = false; map.getContainer().style.cursor = "";
    if (tool === "los" && los.overlay) los.overlay.addTo(map);
    if (tool === "heat") { fillProviders(); refreshHeat(true); }
  }

  /* ---------------------------------- LOS ---------------------------------- */
  function losStatus(t, bad) { var s = $("rt-los-status"); if (s) { s.textContent = t; s.style.color = bad ? "#fca5a5" : ""; } }
  function startPick() {
    los.picking = true; map.getContainer().style.cursor = "crosshair";
    losStatus("לחץ על המפה כדי לבחור את נקודת הייחוס");
  }
  function setRef(ll) {
    los.ref = { lat: ll.lat, lon: ll.lng };
    if (los.refMarker) map.removeLayer(los.refMarker);
    los.refMarker = L.circleMarker(ll, { radius: 8, color: "#fff", weight: 2, fillColor: "#f59e0b", fillOpacity: 1, interactive: false }).addTo(map);
    $("rt-los-ref").textContent = ll.lat.toFixed(5) + ", " + ll.lng.toFixed(5);
    losStatus("נקודת ייחוס נבחרה — לחץ \"חשב LOS\"");
  }
  function computeLos() {
    if (los.busy) return;
    if (!los.ref) { losStatus("בחר קודם נקודת ייחוס", true); return; }
    var R = Math.max(100, Math.min(15000, (parseFloat($("rt-los-radius").value) || 3) * 1000));
    los.hObs = Math.max(0, parseFloat($("rt-los-hobs").value) || 0);
    los.hTgt = Math.max(0, parseFloat($("rt-los-htgt").value) || 0);
    los.radius = R; los.busy = true;
    losStatus("מוריד נתוני גובה…");
    var b = window.RtTerrain.boundsFor(los.ref, R), dem = null;
    var tryLoad = function (z) {
      var d = new window.RtTerrain.Dem(z);
      return d.load(b, function (done, t) { losStatus("טוען נתוני גובה " + done + "/" + t); }).then(function () { dem = d; });
    };
    // prefer the finer zoom; fall back to the coarser one (e.g. only the "Israel" pack is cached offline)
    tryLoad(window.RtTerrain.zoomFor(R)).catch(function () { return tryLoad(12); }).then(function () {
      losStatus("מחשב קו ראייה…");
      return new Promise(function (res) { setTimeout(res, 20); });
    }).then(function () {
      var t0 = Date.now();
      var vs = window.RtTerrain.viewshed(function (la, lo) { return dem.at(la, lo); }, los.ref, R, los.hObs, los.hTgt);
      var cv = window.RtTerrain.renderViewshed(vs, los.ref, 512);
      if (los.overlay) map.removeLayer(los.overlay);
      los.overlay = L.imageOverlay(cv.toDataURL("image/png"), [[b.south, b.west], [b.north, b.east]], { opacity: opacity("rt-los-opacity"), interactive: false }).addTo(map);
      los.vs = vs; los.dem = dem;
      var vis = 0; for (var i = 0; i < vs.vis.length; i++) vis += vs.vis[i];
      losStatus("מוכן · " + Math.round(vis * 100 / vs.vis.length) + "% מהשטח ברדיוס עם קו ראייה (" + (Date.now() - t0) + " מ״ש) · לחץ על המפה לפרטי נקודה");
      map.fitBounds([[b.south, b.west], [b.north, b.east]], { animate: true });
    }).catch(function (e) {
      losStatus((e.message || String(e)) + " — אין נתוני גובה זמינים לאזור. הורד אותם מראש ב-📥 אופליין כשיש רשת.", true);
    }).then(function () { los.busy = false; });
  }
  function clearLos() {
    if (los.overlay) map.removeLayer(los.overlay); if (los.refMarker) map.removeLayer(los.refMarker);
    los.overlay = los.refMarker = los.vs = los.dem = los.ref = null; $("rt-los-ref").textContent = "לא נבחרה";
    losStatus("נוקה"); map.closePopup();
  }
  function showLosPopup(ll) {
    if (!los.vs || !los.dem) return;
    var v = los.vs.visibleAt(ll.lat, ll.lng);
    if (v === null) return;                                              // outside the radius
    var elev = los.dem.at(ll.lat, ll.lng), d = map.distance([los.ref.lat, los.ref.lon], ll);
    openCopyPopup(ll, [
      "קואורדינטות: " + ll.lat.toFixed(6) + ", " + ll.lng.toFixed(6),
      "גובה מעל פני הים: " + f1(elev) + " מ׳",
      "הפרש גובה מנקודת הייחוס: " + (isNaN(elev) ? "—" : (elev - los.vs.refElev >= 0 ? "+" : "") + f1(elev - los.vs.refElev) + " מ׳") +
        " (ייחוס: " + f1(los.vs.refElev) + " מ׳ + צופה " + los.hObs + " מ׳)",
      "מרחק מנקודת הייחוס: " + Math.round(d) + " מ׳",
      "קו ראייה: " + (v ? "יש" : "אין") + " (גובה יעד " + los.hTgt + " מ׳)"
    ]);
  }
  function opacity(id) { var v = parseInt($(id).value, 10); return (isNaN(v) ? 45 : v) / 100; }

  /* -------------------------------- heatmap -------------------------------- */
  function companyIdx() { var s = $("rt-heat-provider"); return s && s.value !== "" ? Number(s.value) : 0; }
  function fillProviders() {
    var s = $("rt-heat-provider"), d = window.RT_ANTENNAS;
    if (!s || !d || s.options.length) return;
    d.companies.forEach(function (c, i) { var o = document.createElement("option"); o.value = i; o.textContent = c; s.appendChild(o); });
    // default: the provider of the current serving cell
    var key = window.state && window.state.servingCell ? /(\d{3})-?(\d{2,3})/.exec(String(window.state.servingCell.plmn || "")) : null;
    var nm = key ? window.RtHeat && ({ "425-01": "PHI", "425-02": "סלקום", "425-03": "פלאפון", "425-07": "PHI", "425-08": "סלקום", "425-19": "PHI" })[key[1] + "-" + key[2]] : null;
    if (nm) { var ix = d.companies.findIndex(function (c) { return c.indexOf(nm) === 0; }); if (ix >= 0) s.value = ix; }
  }
  function model() {
    var ci = companyIdx(), a = window.rtMap && window.rtMap.assoc;
    if (!window.rtMap || !a) { if (window.rtMap) window.rtMap.recompute(); a = window.rtMap && window.rtMap.assoc; }
    if (!heat.model || heat.model.ci !== ci || a !== heat.assocRef) {
      heat.model = window.RtHeat.buildModel(a, window.RT_ANTENNAS, ci, window.rtMap.obsRows());
      heat.assocRef = a;
    }
    return heat.model;
  }
  function stationsNear(m, b) {
    var padLa = 0.06, padLo = 0.07;
    return m.stations.filter(function (s) { return s.lat > b.getSouth() - padLa && s.lat < b.getNorth() + padLa && s.lon > b.getWest() - padLo && s.lon < b.getEast() + padLo; });
  }
  function legend(param) {
    var r = window.RtHeat.RAMPS[param], bar = $("rt-heat-legend-bar"), lab = $("rt-heat-legend-lbl");
    var css = r.stops.map(function (s) { var c = s[1]; return "rgb(" + c[0] + "," + c[1] + "," + c[2] + ") " + Math.round((s[0] - r.min) / (r.max - r.min) * 100) + "%"; }).join(",");
    if (bar) bar.style.background = "linear-gradient(to right," + css + ")";
    if (lab) lab.textContent = r.min + " … " + r.max + " " + r.unit;
  }
  function refreshHeat(force) {
    if (tool !== "heat" || !map || !window.RtHeat || !window.RT_ANTENNAS) return;
    heat.param = $("rt-heat-param").value; legend(heat.param);
    var m = model(), b = map.getBounds().pad(0.05), sz = map.getSize(), near = stationsNear(m, b);
    var w = Math.max(40, Math.min(200, Math.round(sz.x / 3))), h = Math.max(40, Math.min(200, Math.round(sz.y / 3)));
    var cv = document.createElement("canvas"); cv.width = w; cv.height = h;
    var c = cv.getContext("2d"), img = c.createImageData(w, h), d = img.data, la0 = b.getNorth(), lo0 = b.getWest(), dLa = (b.getNorth() - b.getSouth()) / h, dLo = (b.getEast() - b.getWest()) / w;
    var covered = 0;
    for (var j = 0; j < h; j++) {
      var lat = la0 - (j + 0.5) * dLa;
      for (var i = 0; i < w; i++) {
        var p = window.RtHeat.predictAt(m, lat, lo0 + (i + 0.5) * dLo, near), o = (j * w + i) * 4;
        if (!p || p.rsrp < -135) { d[o + 3] = 0; continue; }
        var col = window.RtHeat.colorFor(heat.param, p[heat.param]);
        d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = 255; covered++;
      }
    }
    c.putImageData(img, 0, 0);
    var bounds = [[b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]];
    if (heat.overlay) { heat.overlay.setUrl(cv.toDataURL("image/png")); heat.overlay.setBounds(bounds); heat.overlay.setOpacity(opacity("rt-heat-opacity")); }
    else heat.overlay = L.imageOverlay(cv.toDataURL("image/png"), bounds, { opacity: opacity("rt-heat-opacity"), interactive: false });
    if (!map.hasLayer(heat.overlay)) heat.overlay.addTo(map);
    var bs = m.basis;
    var st = $("rt-heat-status");
    if (st) st.textContent = m.provider + " · " + (bs.layers ? bs.layers + " שכבות תחנה עם התאמה מדודה (" + bs.stationsMeasured + " תחנות)" : "מודל כללי — אין עדיין מדידות מקושרות לספק זה") +
      " · RSSI/RSRQ: " + (bs.rssiFit ? "נלמדו מהמדידות" : "ערכי ברירת מחדל") + " · " + near.length + " תחנות באזור";
  }
  function scheduleHeat() { clearTimeout(heat.timer); heat.timer = setTimeout(function () { refreshHeat(); }, 350); }
  function showHeatPopup(ll) {
    var m = model(), p = window.RtHeat.predictAt(m, ll.lat, ll.lng, stationsNear(m, map.getBounds()));
    if (!p || p.rsrp < -135) { openCopyPopup(ll, ["קואורדינטות: " + ll.lat.toFixed(6) + ", " + ll.lng.toFixed(6), "אין כיסוי צפוי של " + m.provider + " בנקודה זו"]); return; }
    var d = window.RT_ANTENNAS, row = d.rows[p.station.idx], li = d.fields.indexOf("city"), la = d.fields.indexOf("address");
    openCopyPopup(ll, [
      "קואורדינטות: " + ll.lat.toFixed(6) + ", " + ll.lng.toFixed(6),
      "ספק: " + m.provider,
      "RSRP מחושב: " + f1(p.rsrp) + " dBm",
      "RSSI מחושב: " + f1(p.rssi) + " dBm",
      "RSRQ מחושב: " + f1(p.rsrq) + " dB",
      "תחנה משרתת משוערת: " + [row[li], row[la]].filter(Boolean).join(", ") + " · " + Math.round(p.dist) + " מ׳",
      "מודל: " + (p.station.measured ? "התאמה מדודה לתחנה" : (m.basis.providerFit ? "חציון הספק מהמדידות" : "מודל כללי (אין מדידות)"))
    ]);
  }

  /* ---------------------------------- wiring ---------------------------------- */
  function onMapClick(e) {
    if (Date.now() - (window.__rtStationClickAt || 0) < 100) return;     // a station marker was clicked: its own popup wins
    if (tool === "los") { if (los.picking) { los.picking = false; map.getContainer().style.cursor = ""; setRef(e.latlng); } else showLosPopup(e.latlng); }
    else if (tool === "heat" && heat.overlay && map.hasLayer(heat.overlay)) showHeatPopup(e.latlng);
  }
  function attach() {
    if (attached || !window.rtMap || !window.rtMap.map) return;
    map = window.rtMap.map; attached = true;
    $("rt-tool-los").addEventListener("click", function () { activate("los"); });
    $("rt-tool-heat").addEventListener("click", function () { activate("heat"); });
    $("rt-los-pick").addEventListener("click", startPick);
    $("rt-los-go").addEventListener("click", computeLos);
    $("rt-los-clear").addEventListener("click", clearLos);
    $("rt-los-opacity").addEventListener("input", function () { if (los.overlay) los.overlay.setOpacity(opacity("rt-los-opacity")); });
    $("rt-heat-opacity").addEventListener("input", function () { if (heat.overlay) heat.overlay.setOpacity(opacity("rt-heat-opacity")); });
    ["rt-heat-provider", "rt-heat-param"].forEach(function (id) { $(id).addEventListener("change", function () { refreshHeat(true); }); });
    map.on("click", onMapClick);
    map.on("moveend", scheduleHeat);
    setInterval(function () { if (tool === "heat") refreshHeat(); }, 30000);
  }

  /* ------------------------------- offline cache ------------------------------- */
  var off = { running: false };
  var mb = function (b) { return (b / 1048576).toFixed(1) + "MB"; };
  function native() { return window.AndroidModem && window.AndroidModem.getTileCacheStats ? window.AndroidModem : null; }
  function offStats() {
    var n = native(), el = $("off-stats");
    if (!el) return;
    if (!n) { el.textContent = "זמין רק בתוך האפליקציה"; return; }
    try {
      var s = JSON.parse(n.getTileCacheStats());
      el.textContent = "map: " + (s.osm.tiles + s.carto.tiles) + " tiles (" + mb(s.osm.bytes + s.carto.bytes) + ")  |  elevation: " + s.dem.tiles + " tiles (" + mb(s.dem.bytes) + ")  |  " + (s.online ? "online" : "OFFLINE");
    } catch (e) { el.textContent = "—"; }
  }
  function offEstimate() {
    var n = native(), m = window.rtMap && window.rtMap.map, el = $("off-osm-est");
    if (!n || !m || !el) return;
    var b = m.getBounds(), z0 = m.getZoom(), z1 = Math.min(17, z0 + Number($("off-osm-depth").value));
    var c = Number(n.estimateTiles(b.getSouth(), b.getWest(), b.getNorth(), b.getEast(), z0, z1));
    el.textContent = c.toLocaleString() + " אריחים · ~" + (c * 15 / 1024).toFixed(1) + "MB";
  }
  function startDl(kind, b, z0, z1, label) {
    var n = native(); if (!n) { toast("אופליין", "זמין רק בתוך האפליקציה", "warn"); return; }
    var err = n.downloadTiles(kind, b[0], b[1], b[2], b[3], z0, z1);
    if (err) { toast("הורדה", err, "warn"); return; }
    off.running = true; $("off-progress").classList.remove("hidden"); $("off-prog-txt").textContent = label + "…"; $("off-prog-bar").style.width = "0%";
  }
  window.onTileProgress = function (kind, done, total, failed, fin) {
    var bar = $("off-prog-bar"), txt = $("off-prog-txt");
    if (bar) bar.style.width = Math.round(done * 100 / Math.max(1, total)) + "%";
    if (txt) txt.textContent = done.toLocaleString() + " / " + total.toLocaleString() + (failed ? " · נכשלו " + failed : "");
    if (fin) {
      off.running = false; var pr = $("off-progress"); if (pr) pr.classList.add("hidden");
      toast("הורדה הסתיימה", total.toLocaleString() + " אריחים" + (failed ? " (" + failed + " נכשלו)" : ""), failed ? "warn" : "info");
    }
    offStats();
  };
  window.rtOffline = {
    open: function () { $("offline-modal").classList.remove("hidden"); offStats(); offEstimate(); var d = $("off-osm-depth"); if (d && !d._b) { d._b = 1; d.addEventListener("change", offEstimate); } },
    close: function () { $("offline-modal").classList.add("hidden"); },
    downloadView: function () {
      var m = window.rtMap && window.rtMap.map;
      if (!m) { toast("אופליין", "פתח את לשונית המפה תחילה", "warn"); return; }
      var b = m.getBounds(), z0 = m.getZoom(), z1 = Math.min(17, z0 + Number($("off-osm-depth").value));
      startDl(window.rtMapSource ? window.rtMapSource() : "osm", [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()], z0, z1, "מוריד אריחי מפה");
    },
    downloadElevation: function () { startDl("dem", [29.45, 34.2, 33.35, 35.95], 12, 12, "מוריד נתוני גובה לישראל"); },
    cancel: function () { if (native()) native().cancelTileDownload(); },
    clear: function (k) { if (native() && confirm("למחוק את המטמון?")) { native().clearTileCache(k); offStats(); } }
  };

  window.rtTools = { attach: attach, _los: los, _heat: heat, activate: activate, computeLos: computeLos, refreshHeat: refreshHeat, setRef: setRef };
})();
