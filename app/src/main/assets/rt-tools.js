/* Map tools: line-of-sight (LOS) layer and expected-signal heatmap. Glue between the UI panels, rt-terrain.js and rt-heat.js. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
  var f1 = function (v) { return typeof v === "number" && isFinite(v) ? (Math.round(v * 10) / 10).toFixed(1) : "—"; };
  var map = null, attached = false, tool = null;
  // markers of the tools sit ABOVE the user marker, so a point picked on top of "my location" stays visible
  function refIcon() { return L.divIcon({ className: "", iconSize: [30, 30], iconAnchor: [15, 15], html: '<div class="rt-ref"></div>' }); }
  function pinIcon(letter, color) { return L.divIcon({ className: "", iconSize: [28, 28], iconAnchor: [14, 14], html: '<div class="rt-pin" style="background:' + color + '">' + letter + "</div>" }); }

  var los = { ref: null, refMarker: null, overlay: null, vs: null, dem: null, picking: false, busy: false, hObs: 2, hTgt: 1.5, radius: 3000 };
  var link = { A: null, B: null, markers: [], line: null, worst: null, picking: null, busy: false, result: null, dem: null };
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
    if (tool === "link") { linkLayers(false); if (los.overlay) map.removeLayer(los.overlay); }
    if (map.closePopup) map.closePopup();
    tool = next;
    setBtn("rt-tool-los", tool === "los"); setBtn("rt-tool-heat", tool === "heat"); setBtn("rt-tool-link", tool === "link");
    $("rt-panel-link").classList.toggle("hidden", tool !== "link");
    $("rt-panel-los").classList.toggle("hidden", tool !== "los");
    $("rt-panel-heat").classList.toggle("hidden", tool !== "heat");
    los.picking = false; map.getContainer().style.cursor = "";
    if (tool === "los" && los.overlay) los.overlay.addTo(map);
    if (tool === "heat") { fillProviders(); refreshHeat(true); }
    if (tool === "link") { linkLayers(true); linkDraw(); syncLosInLink(); var cbx = $("rt-link-showlos"); if (cbx) { cbx.disabled = !los.overlay; if (!los.overlay) cbx.checked = false; } }
    link.picking = null;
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
    los.refMarker = L.marker(ll, { icon: refIcon(), interactive: false, keyboard: false, zIndexOffset: 3000 }).addTo(map);
    if (map.closePopup) map.closePopup();                               // tapping "my location" also opens its popup: close it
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
      var mapEl2 = $("rt-map"); if (mapEl2 && mapEl2.scrollIntoView) mapEl2.scrollIntoView({ block: "nearest", behavior: "smooth" });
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

  /* --------------------- point-to-point link (line of sight between two points) --------------------- */
  var VERDICT = {
    clear: { color: "#16a34a", text: "✅ יש קו ראייה פתוח (אזור פרנל הראשון פנוי ב-60% ומעלה)" },
    marginal: { color: "#f59e0b", text: "⚠️ יש קו ראייה, אך אזור פרנל חסום חלקית (קישור רדיו עלול להיחלש)" },
    blocked: { color: "#dc2626", text: "⛔ אין קו ראייה — השטח חוסם את הקו" }
  };
  function lkStatus(t, bad) { var e = $("rt-link-status"); if (e) { e.textContent = t; e.style.color = bad ? "#fca5a5" : ""; } var f = $("rt-float-status"); if (f) f.textContent = t; }
  /** the LOS layer computed in the LOS tool can be shown under the link tool as well */
  function syncLosInLink() {
    var cb = $("rt-link-showlos"), want = tool === "link" && cb && cb.checked && los.overlay;
    if (!los.overlay) return;
    if (want) { los.overlay.addTo(map); los.overlay.setOpacity(opacity("rt-los-opacity")); } else if (tool !== "los") map.removeLayer(los.overlay);
  }
  function linkLayers(on) {
    var all = link.markers.concat([link.line, link.worst]).filter(Boolean);
    all.forEach(function (l) { if (on) l.addTo(map); else map.removeLayer(l); });
  }
  function setLinkPoint(which, lat, lon, label) {
    link[which] = { lat: lat, lon: lon, label: label || "" };
    $("rt-link-" + which.toLowerCase()).textContent = lat.toFixed(5) + ", " + lon.toFixed(5) + (label ? " · " + label : "");
    link.picking = null; map.getContainer().style.cursor = ""; if (map.closePopup) map.closePopup();
    link.result = null; linkDraw(); lkStatus(link.A && link.B ? "הנקודות נבחרו — לחץ \"חשב קישור\"" : "בחר גם את הנקודה השנייה");
  }
  function pickLink(which) { link.picking = which; map.getContainer().style.cursor = "crosshair"; lkStatus("לחץ על המפה או על תחנה כדי לבחור את נקודה " + which); }
  // a station marker was clicked while a link point is being picked: use the station's exact position
  window.rtLinkStationPick = function (lat, lon, label) {
    if (tool !== "link" || !link.picking) return false;
    setLinkPoint(link.picking, lat, lon, label); if (map.closePopup) map.closePopup(); return true;
  };
  function linkDraw() {
    link.markers.forEach(function (m) { map.removeLayer(m); }); link.markers = [];
    if (link.line) { map.removeLayer(link.line); link.line = null; }
    if (link.worst) { map.removeLayer(link.worst); link.worst = null; }
    ["A", "B"].forEach(function (w) {
      var p = link[w]; if (!p) return;
      link.markers.push(L.marker([p.lat, p.lon], { icon: pinIcon(w, w === "A" ? "#2563eb" : "#9333ea"), interactive: false, keyboard: false, zIndexOffset: 3000 }).addTo(map));
    });
    if (link.A && link.B) {
      var r = link.result, col = r ? VERDICT[r.verdict].color : "#64748b";
      link.line = L.polyline([[link.A.lat, link.A.lon], [link.B.lat, link.B.lon]], { color: col, weight: 4, opacity: 0.9, dashArray: r && r.verdict !== "clear" ? "10 6" : null, interactive: false }).addTo(map);
      if (r && r.verdict !== "clear") {
        var w = r.verdict === "blocked" ? r.worst : r.fresnelWorst;
        link.worst = L.circleMarker([w.lat, w.lon], { radius: 8, color: "#fff", weight: 2, fillColor: col, fillOpacity: 1, interactive: false }).addTo(map);
      }
    }
  }
  function drawProfile(r) {
    var cv = $("rt-link-chart"); if (!cv) return;
    var W = cv.clientWidth || 340, H = 150, dpr = window.devicePixelRatio || 1;
    cv.width = W * dpr; cv.height = H * dpr; var c = cv.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = "#020617"; c.fillRect(0, 0, W, H);
    var S = r.samples, L0 = 34, R0 = 6, T0 = 8, B0 = 16, pw = W - L0 - R0, ph = H - T0 - B0, D = r.distance;
    var lo = Infinity, hi = -Infinity;
    S.forEach(function (p) { lo = Math.min(lo, p.apparent, p.los - p.f1 * 0.6); hi = Math.max(hi, p.apparent, p.los + p.f1 * 0.6); });
    var pad = Math.max(5, (hi - lo) * 0.08); lo -= pad; hi += pad;
    var x = function (d) { return L0 + d / D * pw; }, y = function (z) { return T0 + (1 - (z - lo) / (hi - lo)) * ph; };
    c.font = "10px sans-serif"; c.fillStyle = "#64748b"; c.strokeStyle = "#1e293b"; c.textAlign = "right"; c.textBaseline = "middle";
    for (var i = 0; i <= 3; i++) { var z = lo + (hi - lo) * i / 3; c.beginPath(); c.moveTo(L0, y(z)); c.lineTo(L0 + pw, y(z)); c.stroke(); c.fillText(Math.round(z), L0 - 3, y(z)); }
    c.textAlign = "center"; c.fillText("0", L0, H - 5); c.fillText((D / 1000).toFixed(1) + " ק״מ", L0 + pw - 14, H - 5);
    // terrain (apparent, incl. earth bulge)
    c.beginPath(); c.moveTo(x(0), y(lo));
    S.forEach(function (p) { c.lineTo(x(p.d), y(p.apparent)); });
    c.lineTo(x(D), y(lo)); c.closePath(); c.fillStyle = "#78583a"; c.fill();
    // Fresnel (60 %) envelope
    c.strokeStyle = "#38bdf8"; c.setLineDash([3, 3]); c.lineWidth = 1;
    [1, -1].forEach(function (sg) { c.beginPath(); S.forEach(function (p, i) { var yy = y(p.los + sg * 0.6 * p.f1); i ? c.lineTo(x(p.d), yy) : c.moveTo(x(p.d), yy); }); c.stroke(); });
    c.setLineDash([]);
    // line of sight
    var col = VERDICT[r.verdict].color; c.strokeStyle = col; c.lineWidth = 2; c.beginPath(); c.moveTo(x(0), y(S[0].los)); c.lineTo(x(D), y(S[S.length - 1].los)); c.stroke();
    // antennas
    c.strokeStyle = "#fff"; c.lineWidth = 2; [[0, r.eA, r.zA], [D, r.eB, r.zB]].forEach(function (a) { c.beginPath(); c.moveTo(x(a[0]), y(a[1])); c.lineTo(x(a[0]), y(a[2])); c.stroke(); });
    if (r.verdict !== "clear") { var w = r.verdict === "blocked" ? r.worst : r.fresnelWorst; c.fillStyle = col; c.beginPath(); c.arc(x(w.d), y(w.apparent), 4, 0, 7); c.fill(); }
  }
  function radioParams() {
    var n = function (id, d) { var v = parseFloat($(id).value); return isNaN(v) ? d : v; };
    return { ptx: n("rt-link-ptx", 43), gtx: n("rt-link-gtx", 15), grx: n("rt-link-grx", 15), loss: n("rt-link-loss", 2), sens: n("rt-link-sens", -100) };
  }
  function budgetLines(r) {
    var b = window.RtTerrain.linkBudget(r, radioParams()), f = function (v) { return (Math.round(v * 10) / 10).toFixed(1); };
    r.budget = b;
    return b;
  }
  function renderBudget(r) {
    var b = budgetLines(r), f = function (v) { return (Math.round(v * 10) / 10).toFixed(1); }, el = $("rt-link-budget");
    var ok = b.margin >= 10 ? "#16a34a" : b.margin >= 0 ? "#f59e0b" : "#dc2626";
    var verdict = b.margin >= 10 ? "קישור תקין (מרווח מעל 10 dB)" : b.margin >= 0 ? "קישור גבולי (מרווח נמוך מ-10 dB)" : "הקישור לא יתקיים (מתחת לרגישות)";
    el.style.color = ok;
    el.innerHTML = "📶 עוצמה צפויה ב-B: <span dir='ltr'>" + f(b.rx) + " dBm</span> · הפסד מסלול <span dir='ltr'>" + f(b.total) + " dB</span>" +
      "<div style='font-weight:400;color:#cbd5e1'>(FSPL <span dir='ltr'>" + f(b.fspl) + "</span> + עקיפה <span dir='ltr'>" + f(b.diffraction) + "</span> dB · EIRP <span dir='ltr'>" + f(b.eirp) + "</span> dBm)</div>" +
      "<div>מרווח מעל הרגישות: <span dir='ltr'>" + (b.margin >= 0 ? "+" : "") + f(b.margin) + " dB</span> — " + verdict + "</div>";
  }
  function linkSummary(r) {
    var a = link.A, b = link.B, fmt = function (v) { return (Math.round(v * 10) / 10).toFixed(1); };
    var w = r.worst;
    return [
      "קישור A↔B: " + VERDICT[r.verdict].text.replace(/^[^ ]+ /, ""),
      "A: " + a.lat.toFixed(6) + ", " + a.lon.toFixed(6) + (a.label ? " (" + a.label + ")" : "") + " · גובה קרקע " + fmt(r.eA) + " מ׳ + אנטנה " + $("rt-link-ha").value + " מ׳",
      "B: " + b.lat.toFixed(6) + ", " + b.lon.toFixed(6) + (b.label ? " (" + b.label + ")" : "") + " · גובה קרקע " + fmt(r.eB) + " מ׳ + אנטנה " + $("rt-link-hb").value + " מ׳",
      "מרחק: " + (r.distance / 1000).toFixed(2) + " ק״מ · תדר " + r.fGHz + " GHz · k=" + fmt(r.k),
      "מרווח מינימלי מעל השטח: " + fmt(r.minClear) + " מ׳ (במרחק " + Math.round(w.d) + " מ׳ מ-A, גובה שטח " + fmt(w.terrain) + " מ׳)",
      "ניצול אזור פרנל ראשון בנקודה הקריטית: " + (isFinite(r.minRatio) ? Math.round(r.minRatio * 100) + "% פנוי" : "—")
    ].concat(r.budget ? [
      "הפסד מסלול: " + fmt(r.budget.total) + " dB (FSPL " + fmt(r.budget.fspl) + " + עקיפה " + fmt(r.budget.diffraction) + ")",
      "EIRP ב-A: " + fmt(r.budget.eirp) + " dBm (הספק " + $("rt-link-ptx").value + " dBm, רווח " + $("rt-link-gtx").value + " dBi, כבלים " + $("rt-link-loss").value + " dB)",
      "עוצמה צפויה ב-B: " + fmt(r.budget.rx) + " dBm (רווח אנטנה B " + $("rt-link-grx").value + " dBi)",
      "מרווח מעל הרגישות (" + fmt(r.budget.sens) + " dBm): " + fmt(r.budget.margin) + " dB",
      "מודל: FSPL + עקיפת קצה-סכין (ITU-R P.526, Bullington), שטח בלבד — ללא מבנים, עצים, גשם והחלשות"
    ] : []).join("\n");
  }
  function computeLink() {
    if (link.busy) return;
    if (!link.A || !link.B) { lkStatus("בחר את שתי הנקודות A ו-B", true); return; }
    var hA = Math.max(0, parseFloat($("rt-link-ha").value) || 0), hB = Math.max(0, parseFloat($("rt-link-hb").value) || 0), f = parseFloat($("rt-link-f").value) || 2.1;
    var D = window.RtTerrain && Math.hypot((link.B.lon - link.A.lon) * 111320 * Math.cos(link.A.lat * Math.PI / 180), (link.B.lat - link.A.lat) * 111320);
    if (D > 80000) { lkStatus("המרחק גדול מדי (מעל 80 ק״מ)", true); return; }
    if (D < 20) { lkStatus("הנקודות קרובות מדי", true); return; }
    link.busy = true; lkStatus("טוען נתוני גובה…");
    var pad = 0.004, b = { south: Math.min(link.A.lat, link.B.lat) - pad, north: Math.max(link.A.lat, link.B.lat) + pad, west: Math.min(link.A.lon, link.B.lon) - pad, east: Math.max(link.A.lon, link.B.lon) + pad };
    var dem = null;
    var tryLoad = function (z) { var d = new window.RtTerrain.Dem(z); return d.load(b, function (done, t) { lkStatus("טוען נתוני גובה " + done + "/" + t); }).then(function () { dem = d; }); };
    tryLoad(D > 30000 ? 12 : 13).catch(function () { return tryLoad(12); }).then(function () {
      var r = window.RtTerrain.profile(function (la, lo) { return dem.at(la, lo); }, link.A, link.B, hA, hB, f, 4 / 3);
      link.result = r; link.dem = dem; linkDraw();
      lkStatus(VERDICT[r.verdict].text); $("rt-link-status").style.color = VERDICT[r.verdict].color;
      renderBudget(r);
      $("rt-link-detail").textContent = linkSummary(r);
      $("rt-link-out").classList.remove("hidden"); drawProfile(r);
      map.fitBounds([[b.south, b.west], [b.north, b.east]], { animate: true, padding: [30, 30] });
      var mapEl = $("rt-map"); if (mapEl && mapEl.scrollIntoView) mapEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }).catch(function (e) { lkStatus((e.message || String(e)) + " — הורד נתוני גובה מראש ב-📥 אופליין כשיש רשת.", true); }).then(function () { link.busy = false; });
  }
  function clearLink() {
    link.A = link.B = link.result = null; $("rt-link-a").textContent = "לא נבחרה"; $("rt-link-b").textContent = "לא נבחרה";
    $("rt-link-out").classList.add("hidden"); linkDraw(); lkStatus("נוקה"); link.picking = null; map.getContainer().style.cursor = "";
  }
  function swapLink() {
    if (!link.A || !link.B) return;
    var A = link.A, B = link.B, ha = $("rt-link-ha").value; $("rt-link-ha").value = $("rt-link-hb").value; $("rt-link-hb").value = ha;
    setLinkPoint("A", B.lat, B.lon, B.label); setLinkPoint("B", A.lat, A.lon, A.label);
  }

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
    if (tool === "link") { if (link.picking) setLinkPoint(link.picking, e.latlng.lat, e.latlng.lng, ""); return; }
    if (tool === "los") { if (los.picking) { los.picking = false; map.getContainer().style.cursor = ""; setRef(e.latlng); } else showLosPopup(e.latlng); }
    else if (tool === "heat" && heat.overlay && map.hasLayer(heat.overlay)) showHeatPopup(e.latlng);
  }
  /**
   * Markers (my location, stations, saved points) swallow taps: Leaflet fires "click" on the marker only, never on the map.
   * While a LOS-reference / link point is being picked, markers call this so the tap still picks that exact position.
   */
  window.rtToolPick = function (ll, label) {
    var lat = ll.lat, lon = ll.lng != null ? ll.lng : ll.lon;
    if (tool === "los" && los.picking) { los.picking = false; map.getContainer().style.cursor = ""; setRef({ lat: lat, lng: lon }); return true; }
    if (tool === "link" && link.picking) { setLinkPoint(link.picking, lat, lon, label || ""); return true; }
    return false;
  };
  function attach() {
    if (attached || !window.rtMap || !window.rtMap.map) return;
    map = window.rtMap.map; attached = true;
    $("rt-tool-los").addEventListener("click", function () { activate("los"); });
    $("rt-tool-heat").addEventListener("click", function () { activate("heat"); });
    $("rt-tool-link").addEventListener("click", function () { activate("link"); });
    $("rt-link-pick-a").addEventListener("click", function () { pickLink("A"); });
    $("rt-link-pick-b").addEventListener("click", function () { pickLink("B"); });
    $("rt-link-swap").addEventListener("click", swapLink);
    $("rt-link-showlos").addEventListener("change", syncLosInLink);
    $("rt-link-a-from-los").addEventListener("click", function () {
      if (!los.ref) { lkStatus("אין נקודת ייחוס של LOS — חשב קודם שכבת LOS", true); return; }
      setLinkPoint("A", los.ref.lat, los.ref.lon, "נקודת ייחוס LOS");
    });
    // radio parameters do not need new terrain data: recompute the budget immediately; the user's choice is kept between sessions
    var rpGet = function (k) {
      try { if (window.AndroidModem && window.AndroidModem.getPref) { var v = window.AndroidModem.getPref(k); if (v !== "") return v; } } catch (e) {}
      try { return localStorage.getItem(k); } catch (e) { return null; }
    };
    var rpSet = function (k, v) {
      try { if (window.AndroidModem && window.AndroidModem.setPref) window.AndroidModem.setPref(k, String(v)); } catch (e) {}
      try { localStorage.setItem(k, String(v)); } catch (e) {}
    };
    var syncPreset = function (id) {                                   // the preset list follows the number; no match = "custom"
      var sel = $(id + "-p"); if (!sel) return;
      var v = parseFloat($(id).value), hit = "";
      Array.prototype.forEach.call(sel.options, function (o) { if (o.value !== "" && parseFloat(o.value) === v) hit = o.value; });
      sel.value = hit;
    };
    var radioChanged = function () { if (link.result) { renderBudget(link.result); $("rt-link-detail").textContent = linkSummary(link.result); } };
    ["rt-link-ptx", "rt-link-gtx", "rt-link-grx", "rt-link-loss", "rt-link-sens"].forEach(function (id) {
      var saved = rpGet("rt_" + id.replace(/-/g, "_")); if (saved != null && saved !== "" && !isNaN(parseFloat(saved))) $(id).value = saved;
      syncPreset(id);
      $(id).addEventListener("input", function () { rpSet("rt_" + id.replace(/-/g, "_"), $(id).value); syncPreset(id); radioChanged(); });
      var sel = $(id + "-p");
      if (sel) sel.addEventListener("change", function () {
        if (sel.value === "") { $(id).focus(); return; }               // custom: type the value
        $(id).value = sel.value; rpSet("rt_" + id.replace(/-/g, "_"), sel.value); radioChanged();
      });
    });
    $("rt-link-go").addEventListener("click", computeLink);
    $("rt-link-clear").addEventListener("click", clearLink);
    $("rt-link-copy").addEventListener("click", function () { if (link.result && window.rtCopyText) window.rtCopyText(linkSummary(link.result)); });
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

  window.rtTools = { attach: attach, _los: los, _heat: heat, _link: link, activate: activate, computeLos: computeLos, refreshHeat: refreshHeat, setRef: setRef };
})();
