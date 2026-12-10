/* Place search (dynamic, as you type), saved points of interest, and sharing / navigation (Waze, Google Maps).
   Search sources: typed coordinates or map links, saved points, the antenna stations (all work offline),
   and — when online — Photon (OpenStreetMap, built for search-as-you-type) with Nominatim as a fallback. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); };
  var map = null, poiLayer = null, tempMarker = null, pois = [], token = 0, timer = null, pending = {};
  var STORE_KEY = "rt_pois_v1";
  var toast = function (t, m, k) { if (typeof showToast === "function") showToast(t, m, k); };
  var nat = function () { return window.AndroidModem || null; };
  var isOnline = function () { return window.state && window.state.online !== null ? window.state.online : navigator.onLine; };
  var d6 = function (v) { return Number(v).toFixed(6); };

  /* ------------------------------ storage ------------------------------ */
  function loadPois() {
    var raw = "";
    try { if (nat() && nat().loadPoisFromDevice) raw = nat().loadPoisFromDevice(); } catch (e) {}
    if (!raw) { try { raw = localStorage.getItem(STORE_KEY) || ""; } catch (e) {} }
    try { pois = raw ? JSON.parse(raw) : []; } catch (e) { pois = []; }
    if (!Array.isArray(pois)) pois = [];
  }
  function savePois() {
    var s = JSON.stringify(pois);
    try { if (nat() && nat().savePoisToDevice) nat().savePoisToDevice(s); } catch (e) {}
    try { localStorage.setItem(STORE_KEY, s); } catch (e) {}
    renderPoiMarkers(); renderPoiList();
  }

  /* ------------------------- share / navigate links ------------------------- */
  function links(pt) {
    var ll = d6(pt.lat) + "," + d6(pt.lon);
    return { gmaps: "https://www.google.com/maps/search/?api=1&query=" + ll, waze: "https://waze.com/ul?ll=" + ll + "&navigate=yes" };
  }
  function shareTextOf(pt) {
    var l = links(pt);
    return (pt.name ? pt.name + "\n" : "") + (pt.note ? pt.note + "\n" : "") + d6(pt.lat) + ", " + d6(pt.lon) +
      "\nGoogle Maps: " + l.gmaps + "\nWaze: " + l.waze;
  }
  function doShare(pt) {
    var text = shareTextOf(pt);
    if (nat() && nat().shareText) { nat().shareText(text, pt.name || "נקודה"); return; }
    if (navigator.share) { navigator.share({ title: pt.name || "נקודה", text: text }).catch(function () {}); return; }
    if (window.rtCopyText) window.rtCopyText(text);
    toast("שיתוף", "פרטי הנקודה הועתקו ללוח");
  }
  function openIn(app, pt) {
    if (nat() && nat().openLocation) { nat().openLocation(app, pt.lat, pt.lon, pt.name || ""); return; }
    window.open(links(pt)[app === "waze" ? "waze" : "gmaps"], "_blank");
  }
  function copyCoords(pt) { if (window.rtCopyText) window.rtCopyText(d6(pt.lat) + ", " + d6(pt.lon)); }

  /* ------------------------------ point popup ------------------------------ */
  function findSaved(pt) {
    if (pt.id) return pois.filter(function (p) { return p.id === pt.id; })[0] || null;
    for (var i = 0; i < pois.length; i++) if (Math.abs(pois[i].lat - pt.lat) < 0.00004 && Math.abs(pois[i].lon - pt.lon) < 0.00004) return pois[i];
    return null;
  }
  function popupHtml(pt) {
    var saved = findSaved(pt), btn = 'style="padding:2px 7px;border:1px solid #94a3b8;border-radius:6px;background:#f1f5f9;font-size:12px;margin:2px 2px 0 0"';
    var h = '<div dir="rtl" style="font:12px/1.5 sans-serif;min-width:210px;max-width:260px">';
    h += "<div><b>" + esc(saved ? saved.name : (pt.name || "נקודה במפה")) + "</b></div>";
    if (pt.sub) h += '<div style="color:#475569">' + esc(pt.sub) + "</div>";
    h += '<div dir="ltr" style="text-align:right;color:#0f172a;margin:2px 0">' + d6(pt.lat) + ", " + d6(pt.lon) + "</div>";
    if (saved) h += '<div style="margin:3px 0"><input data-act="name" value="' + esc(saved.name) + '" style="width:62%;border:1px solid #cbd5e1;border-radius:5px;padding:1px 4px"> <button data-act="rename" ' + btn + ">עדכן</button></div>";
    h += "<div>" +
      (saved ? '<button data-act="unsave" ' + btn + ">🗑 הסר</button>" : '<button data-act="save" ' + btn + ">⭐ שמור</button>") +
      '<button data-act="share" ' + btn + ">📤 שתף</button>" +
      '<button data-act="waze" ' + btn + ">🚗 Waze</button>" +
      '<button data-act="gmaps" ' + btn + ">🗺️ Google Maps</button>" +
      '<button data-act="copy" ' + btn + ">📋 העתק</button></div></div>";
    return h;
  }
  function wire(el, pt) {
    if (!el) return;
    el.querySelectorAll("[data-act]").forEach(function (b) {
      var act = b.getAttribute("data-act");
      if (act === "name") return;
      b.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var saved = findSaved(pt);
        if (act === "save") { var p = { id: Date.now() + "" + Math.floor(Math.random() * 1000), name: pt.name || ("נקודה " + (pois.length + 1)), note: pt.sub || "", lat: pt.lat, lon: pt.lon, ts: Date.now() }; pois.push(p); pt.id = p.id; savePois(); toast("נשמר", p.name); reopen(pt); }
        else if (act === "unsave" && saved) { pois = pois.filter(function (x) { return x !== saved; }); delete pt.id; savePois(); toast("הוסר", saved.name); reopen(pt); }
        else if (act === "rename" && saved) { var inp = el.querySelector('[data-act="name"]'); if (inp && inp.value.trim()) { saved.name = inp.value.trim(); savePois(); reopen(pt); } }
        else if (act === "share") doShare(saved || pt);
        else if (act === "waze") openIn("waze", saved || pt);
        else if (act === "gmaps") openIn("gmaps", saved || pt);
        else if (act === "copy") { copyCoords(pt); }
      });
    });
  }
  var curPopup = null;
  function reopen(pt) { openPointPopup(pt); }
  function openPointPopup(pt) {
    if (!map) return;
    if (curPopup) map.closePopup(curPopup);
    curPopup = L.popup({ maxWidth: 280, closeOnClick: false, autoClose: true, autoPanPadding: [10, 60] }).setLatLng([pt.lat, pt.lon]).setContent(popupHtml(pt)).openOn(map);
    wire(curPopup.getElement(), pt);
  }

  /* ------------------------------ POI markers ------------------------------ */
  function renderPoiMarkers() {
    if (!map) return;
    if (!poiLayer) poiLayer = L.layerGroup().addTo(map);
    poiLayer.clearLayers();
    pois.forEach(function (p) {
      var m = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "", html: '<div style="font-size:22px;line-height:22px;text-shadow:0 0 3px #000">⭐</div>', iconSize: [22, 22], iconAnchor: [11, 11] }), title: p.name });
      m.on("click", function () { window.__rtStationClickAt = Date.now(); if (window.rtToolPick && window.rtToolPick({ lat: p.lat, lng: p.lon }, p.name)) return; openPointPopup({ id: p.id, lat: p.lat, lon: p.lon, name: p.name, sub: p.note }); });
      poiLayer.addLayer(m);
    });
  }
  function flyTo(pt, zoom) {
    if (!map) return;
    map.setView([pt.lat, pt.lon], Math.max(map.getZoom(), zoom || 16), { animate: true });
    if (window.rtMap && window.rtMap.setAutoCenter) window.rtMap.setAutoCenter(false, true);
  }
  function showTemp(pt) {
    if (tempMarker) map.removeLayer(tempMarker);
    tempMarker = L.circleMarker([pt.lat, pt.lon], { radius: 9, color: "#fff", weight: 2, fillColor: "#f97316", fillOpacity: 0.95, interactive: false }).addTo(map);
  }

  /* --------------------------------- search --------------------------------- */
  function parseCoords(q) {
    q = q.trim();
    var m = /@(-?\d+\.\d+),(-?\d+\.\d+)/.exec(q) || /[?&](?:q|query|ll|destination)=(-?\d+\.\d+)[, ](-?\d+\.\d+)/.exec(q);
    if (!m) m = /^\(?\s*(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/.exec(q);
    if (!m) return null;
    var a = parseFloat(m[1]), b = parseFloat(m[2]);
    if (Math.abs(a) <= 90 && Math.abs(b) <= 180) return { lat: a, lon: b };
    if (Math.abs(b) <= 90 && Math.abs(a) <= 180) return { lat: b, lon: a };          // given as lon,lat
    return null;
  }
  function localResults(q) {
    var out = [], ql = q.toLowerCase(), c = parseCoords(q);
    if (c) out.push({ kind: "coord", icon: "📍", title: d6(c.lat) + ", " + d6(c.lon), sub: "קואורדינטות", lat: c.lat, lon: c.lon, name: "נקודה" });
    pois.forEach(function (p) { if ((p.name + " " + (p.note || "")).toLowerCase().indexOf(ql) >= 0) out.push({ kind: "poi", icon: "⭐", title: p.name, sub: p.note || "נקודה שמורה", lat: p.lat, lon: p.lon, id: p.id, name: p.name }); });
    var d = window.RT_ANTENNAS;
    if (d && ql.length >= 2) {
      var li = {}; d.fields.forEach(function (f, i) { li[f] = i; }); var n = 0;
      for (var i = 0; i < d.rows.length && n < 5; i++) {
        var r = d.rows[i], txt = (r[li.city] + " " + r[li.address] + " " + r[li.siteNo] + " " + d.companies[r[li.company]]).toLowerCase();
        if (txt.indexOf(ql) >= 0) { n++; out.push({ kind: "station", icon: "📡", title: d.companies[r[li.company]] + " · " + r[li.city] + (r[li.address] ? ", " + r[li.address] : ""), sub: "אתר " + r[li.siteNo], lat: r[0], lon: r[1], idx: i, name: r[li.city] + ", " + r[li.address] }); }
      }
    }
    return out;
  }
  function photonUrl(q, c) {
    return "https://photon.komoot.io/api/?limit=8&q=" + encodeURIComponent(q) + (c ? "&lat=" + c.lat.toFixed(4) + "&lon=" + c.lng.toFixed(4) : "");
  }
  function parsePhoton(j) {
    return (j.features || []).map(function (f) {
      var p = f.properties || {}, g = f.geometry.coordinates;
      var street = [p.street, p.housenumber].filter(Boolean).join(" "), sub = [street, p.city || p.district, p.state, p.country].filter(Boolean).join(", ");
      return { kind: "place", icon: "🔎", title: p.name || street || sub, sub: sub, lat: g[1], lon: g[0], name: p.name || street };
    });
  }
  function parseNominatim(a) {
    return (a || []).map(function (x) { return { kind: "place", icon: "🔎", title: x.name || x.display_name.split(",")[0], sub: x.display_name, lat: parseFloat(x.lat), lon: parseFloat(x.lon), name: x.name || x.display_name.split(",")[0] }; });
  }
  function onlineSearch(q, myToken, cb) {
    var c = map ? map.getCenter() : null;
    if (nat() && nat().searchPlaces) {
      pending[myToken] = cb;
      nat().searchPlaces(String(myToken), "photon", q, c ? c.lat : 0, c ? c.lng : 0);
      return;
    }
    fetch(photonUrl(q, c)).then(function (r) { return r.json(); }).then(function (j) { cb(parsePhoton(j)); }).catch(function () { cb(null); });
  }
  // native callback: provider, raw json text or "" on failure
  window.onPlaceResults = function (tok, provider, text) {
    var cb = pending[tok]; if (!cb) return; delete pending[tok];
    var res = null;
    try { if (text) res = provider === "photon" ? parsePhoton(JSON.parse(text)) : parseNominatim(JSON.parse(text)); } catch (e) { res = null; }
    cb(res, provider);
  };

  function renderResults(items, note) {
    var box = $("rt-search-results"); if (!box) return;
    if (!items.length && !note) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    box.classList.remove("hidden");
    box.innerHTML = items.map(function (it, i) {
      return '<div class="rt-sr px-2 py-1.5 border-b border-slate-800 cursor-pointer hover:bg-slate-800" data-i="' + i + '"><div class="text-slate-100">' + it.icon + " " + esc(it.title) +
        '</div><div class="text-[10px] text-slate-400">' + esc(it.sub) + "</div></div>";
    }).join("") + (note ? '<div class="px-2 py-1 text-[10px] text-amber-300">' + esc(note) + "</div>" : "");
    box._items = items;
    box.querySelectorAll(".rt-sr").forEach(function (el) { el.addEventListener("click", function () { choose(items[+el.getAttribute("data-i")]); }); });
  }
  function choose(it) {
    $("rt-search-results").classList.add("hidden");
    $("rt-search-input").value = it.title;
    if (it.kind === "station" && window.rtMap && window.rtMap.openStation) { window.rtMap.openStation(it.idx); return; }
    var pt = { lat: it.lat, lon: it.lon, name: it.name || it.title, sub: it.sub, id: it.id };
    flyTo(pt, 17); showTemp(pt);
    setTimeout(function () { openPointPopup(pt); }, 350);
  }
  function runSearch() {
    var q = $("rt-search-input").value.trim();
    if (q.length < 2) { renderResults([]); return; }
    var local = localResults(q), my = ++token;
    renderResults(local, isOnline() ? "" : "אופליין — מחפש בנקודות שמורות, קואורדינטות ותחנות");
    if (!isOnline() || parseCoords(q) || q.length < 3) return;
    onlineSearch(q, my, function (res, prov) {
      if (my !== token) return;                                  // a newer query replaced this one
      if (res === null) { renderResults(local, "חיפוש מקומות אונליין לא זמין כרגע"); return; }
      renderResults(local.concat(res), res.length ? "" : "לא נמצאו מקומות");
    });
  }
  function onInput() { clearTimeout(timer); timer = setTimeout(runSearch, 450); }

  /* ------------------------------ saved points panel ------------------------------ */
  function renderPoiList() {
    var el = $("poi-list"); if (!el) return;
    var f = ($("poi-filter") ? $("poi-filter").value : "").toLowerCase();
    var list = pois.filter(function (p) { return !f || (p.name + " " + (p.note || "")).toLowerCase().indexOf(f) >= 0; }).slice().sort(function (a, b) { return b.ts - a.ts; });
    $("poi-count").textContent = pois.length ? "(" + pois.length + ")" : "";
    if (!list.length) { el.innerHTML = '<div class="text-slate-500 text-center py-4">אין נקודות שמורות. לחץ לחיצה ארוכה על המפה או חפש מקום ולחץ ⭐ שמור.</div>'; return; }
    el.innerHTML = list.map(function (p) {
      return '<div class="bg-slate-950 border border-slate-800 rounded-lg p-2" data-id="' + esc(p.id) + '"><div class="font-bold text-slate-100">⭐ ' + esc(p.name) + '</div>' +
        '<div class="text-[11px] text-slate-400" dir="ltr" style="text-align:right">' + d6(p.lat) + ", " + d6(p.lon) + '</div>' +
        '<div class="flex flex-wrap gap-1 mt-1 text-[11px]">' +
        '<button data-a="go" class="px-2 py-0.5 rounded bg-cyan-600 text-white">הצג</button><button data-a="share" class="px-2 py-0.5 rounded bg-slate-700 text-slate-100">📤 שתף</button>' +
        '<button data-a="waze" class="px-2 py-0.5 rounded bg-slate-700 text-slate-100">🚗 Waze</button><button data-a="gmaps" class="px-2 py-0.5 rounded bg-slate-700 text-slate-100">🗺️ Google</button>' +
        '<button data-a="del" class="px-2 py-0.5 rounded bg-slate-800 text-rose-300 border border-slate-700">🗑</button></div></div>';
    }).join("");
    el.querySelectorAll("[data-id]").forEach(function (card) {
      var p = pois.filter(function (x) { return x.id === card.getAttribute("data-id"); })[0];
      card.querySelectorAll("[data-a]").forEach(function (b) {
        b.addEventListener("click", function () {
          var a = b.getAttribute("data-a");
          if (a === "go") { closePanel(); flyTo(p, 17); setTimeout(function () { openPointPopup({ id: p.id, lat: p.lat, lon: p.lon, name: p.name, sub: p.note }); }, 350); }
          else if (a === "share") doShare(p); else if (a === "waze") openIn("waze", p); else if (a === "gmaps") openIn("gmaps", p);
          else if (a === "del" && confirm("להסיר את הנקודה?")) { pois = pois.filter(function (x) { return x !== p; }); savePois(); }
        });
      });
    });
  }
  function exportPois() {
    if (!pois.length) { toast("נקודות", "אין נקודות לייצוא", "warn"); return; }
    var q = function (v) { v = String(v == null ? "" : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var csv = "﻿" + ["name,note,lat,lon,google_maps,waze,saved_at"].concat(pois.map(function (p) {
      var l = links(p); return [q(p.name), q(p.note), d6(p.lat), d6(p.lon), q(l.gmaps), q(l.waze), new Date(p.ts).toISOString()].join(",");
    })).join("\n") + "\n";
    var name = "rt_points_" + Date.now() + ".csv";
    if (nat() && nat().saveExportFile) { nat().saveExportFile(name, csv); toast("נשמר", "Downloads/" + name); }
    else { var a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = name; a.click(); }
  }
  function openPanel() { renderPoiList(); $("poi-modal").classList.remove("hidden"); }
  function closePanel() { $("poi-modal").classList.add("hidden"); }

  /* ----------------------------------- wiring ----------------------------------- */
  function attach() {
    if (map || !window.rtMap || !window.rtMap.map) return;
    map = window.rtMap.map;
    loadPois(); renderPoiMarkers(); renderPoiList();
    map.on("contextmenu", function (e) { showTemp({ lat: e.latlng.lat, lon: e.latlng.lng }); openPointPopup({ lat: e.latlng.lat, lon: e.latlng.lng, name: "" }); });   // long-press
    var inp = $("rt-search-input");
    inp.addEventListener("input", onInput);
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { clearTimeout(timer); runSearch(); } });
    inp.addEventListener("focus", function () { if (inp.value.trim().length >= 2) runSearch(); });
    $("rt-search-clear").addEventListener("click", function () { inp.value = ""; renderResults([]); if (tempMarker) { map.removeLayer(tempMarker); tempMarker = null; } });
    $("rt-poi-btn").addEventListener("click", openPanel);
    document.addEventListener("click", function (e) { var box = $("rt-search-results"); if (box && !box.contains(e.target) && e.target !== inp) box.classList.add("hidden"); });
  }
  loadPois();
  window.rtPlaces = { attach: attach, openIn: openIn, share: doShare, openPointPopup: openPointPopup, openPanel: openPanel, closePanel: closePanel, exportPois: exportPois, filter: renderPoiList,
    _pois: function () { return pois; }, _parse: parseCoords, _share: shareTextOf, _local: localResults };
})();
