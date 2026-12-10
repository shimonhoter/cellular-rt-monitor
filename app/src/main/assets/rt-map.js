/* Real map (Leaflet + OpenStreetMap tiles) with Israeli cellular antenna sites (data.gov.il, Ministry of
   Environmental Protection), the user's location, and modem observations linked to physical sites. */
(function () {
  "use strict";
  var map = null, userMarker = null, accCircle = null, antLayer = null, built = false;
  var loc = null, autoCenter = false;
  var markers = {};                 // dataset row index -> circleMarker (kept across refreshes so open popups survive)
  var forceIdx = null;              // a station that must stay on the map (opened from search)
  var openIdx = null;               // index of the station whose popup is currently open
  var assoc = null, assocTs = 0;    // result of RtAssoc.associate()
  var COLORS = ["#22c55e", "#f59e0b", "#a855f7", "#38bdf8", "#f43f5e"];
  var CONF_COLOR = { high: "#16a34a", mid: "#f59e0b", low: "#ef4444" };
  var CONF_LABEL = { high: "גבוהה", mid: "בינונית", low: "נמוכה" };
  var $ = function (id) { return document.getElementById(id); };
  // settings are kept natively (SharedPreferences, committed at once) and in localStorage as a fallback
  function prefGet(k) {
    try { if (window.AndroidModem && window.AndroidModem.getPref) { var v = window.AndroidModem.getPref(k); if (v !== "") return v; } } catch (e) {}
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function prefSet(k, v) {
    try { if (window.AndroidModem && window.AndroidModem.setPref) window.AndroidModem.setPref(k, String(v)); } catch (e) {}
    try { localStorage.setItem(k, String(v)); } catch (e) {}
  }
  var esc = function (v) {
    return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  };
  var f1 = function (v) { return typeof v === "number" && isFinite(v) ? (Math.round(v * 10) / 10).toFixed(1) : ""; };

  function data() { return window.RT_ANTENNAS || null; }
  function f(row, name) { return row[data().fields.indexOf(name)]; }

  /* ----------------------------- controls ----------------------------- */
  /* ----------------- heading-up navigation (like Waze) while auto-centering ----------------- */
  var heading = null, lastPos = null, bearingAnim = null, curBearing = 0, lastBearingSet = 0;
  var canRotate = function () { return !!(map && map.setBearing); };
  function norm(a) { return ((a % 360) + 360) % 360; }
  function shortest(from, to) { var d = norm(to - from); return d > 180 ? d - 360 : d; }
  function setBearingSmooth(target) {
    if (!canRotate()) return;
    if (bearingAnim) { cancelAnimationFrame(bearingAnim); bearingAnim = null; }
    var from = curBearing, delta = shortest(from, target), t0 = performance.now(), dur = 600;
    if (Math.abs(delta) < 0.5) return;
    (function step(now) {
      var k = Math.min(1, (now - t0) / dur), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;   // ease in-out
      curBearing = norm(from + delta * e); map.setBearing(curBearing); updateUserMarker();
      if (k < 1) bearingAnim = requestAnimationFrame(step); else bearingAnim = null;
    })(t0);
  }
  /** heading (degrees clockwise from north) from the device bearing when moving, otherwise from successive positions */
  function updateHeading(lat, lon, bearingDev, speed) {
    if (typeof bearingDev === "number" && !isNaN(bearingDev) && typeof speed === "number" && speed >= 1.0) { heading = norm(bearingDev); lastPos = { lat: lat, lon: lon }; return; }
    if (!lastPos) { lastPos = { lat: lat, lon: lon }; return; }
    var d = window.RtAssoc ? window.RtAssoc.dist(lastPos.lat, lastPos.lon, lat, lon) : 0;
    if (d >= 8) {                                                      // moved enough to know the direction
      var y = Math.sin((lon - lastPos.lon) * Math.PI / 180) * Math.cos(lat * Math.PI / 180);
      var x = Math.cos(lastPos.lat * Math.PI / 180) * Math.sin(lat * Math.PI / 180) - Math.sin(lastPos.lat * Math.PI / 180) * Math.cos(lat * Math.PI / 180) * Math.cos((lon - lastPos.lon) * Math.PI / 180);
      heading = norm(Math.atan2(y, x) * 180 / Math.PI); lastPos = { lat: lat, lon: lon };
    }
  }
  /* ---- compass mode: the phone's pointing direction (top edge / back when upright) drives the map orientation + a pointer line ---- */
  var compassOffset = 0, compassRaw = null, calibrating = false, compassRotate = false;
  compassRotate = prefGet("rt_compass_rotate") === "1";
  // one calibration per pointing axis: the phone's top edge (flat / tilted) and its back (upright) need different corrections
  var compassOffs = { top: parseFloat(prefGet("rt_compass_offset")) || 0 };
  compassOffs.back = isNaN(parseFloat(prefGet("rt_compass_offset_back"))) ? compassOffs.top : parseFloat(prefGet("rt_compass_offset_back"));
  compassOffset = compassOffs.top;
  var offKey = function (m) { return m === "back" ? "rt_compass_offset_back" : "rt_compass_offset"; };
  var compassOn = false, compassAz = null, compassTilt = null, compassMode = "", compassAcc = -1, compassLine = null, lastCompassCenter = 0, devHandler = null;
  var COMPASS_NAMES = ["צפון", "צפון-צפון-מזרח", "צפון-מזרח", "מזרח-צפון-מזרח", "מזרח", "מזרח-דרום-מזרח", "דרום-מזרח", "דרום-דרום-מזרח", "דרום", "דרום-דרום-מערב", "דרום-מערב", "מערב-דרום-מערב", "מערב", "מערב-צפון-מערב", "צפון-מערב", "צפון-צפון-מערב"];
  var compassName = function (a) { return COMPASS_NAMES[Math.round(a / 22.5) % 16]; };
  function upHeading() {                                   // geographic direction that should point up on screen
    if (compassOn) return compassRotate && compassAz != null ? compassAz : null;     // compass mode: fixed map unless rotation is switched on
    if (autoCenter && heading != null) return heading;
    return null;
  }
  function applyOrientation() {
    if (!canRotate()) return;
    var up = upHeading(); if (up == null) return;
    var now = Date.now();
    if (compassOn && compassRotate && compassAz != null) { // the compass is already smoothed natively: follow it directly
      if (Math.abs(shortest(curBearing, -up)) >= 1.5 && now - lastBearingSet > 120) { lastBearingSet = now; curBearing = norm(-up); map.setBearing(curBearing); updateUserMarker(); }
      return;
    }
    // leaflet-rotate: bearing b turns the map clockwise by b, so "heading up" needs b = -heading
    if (Math.abs(shortest(curBearing, -up)) >= 4 && now - lastBearingSet > 700) { lastBearingSet = now; setBearingSmooth(norm(-up)); }
  }
  function syncMapBar() {
    var set = function (id, on) { var e = $(id); if (e) e.classList.toggle("on", !!on); };
    set("rt-mb-compass", compassOn); set("rt-mb-auto", autoCenter); set("rt-mb-full", document.body.classList.contains("rt-fullmap"));
  }
  function bearingTo(lat1, lon1, lat2, lon2) {
    var r = Math.PI / 180, y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r),
        x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
    return norm(Math.atan2(y, x) * 180 / Math.PI);
  }
  function setOffset(v) {
    compassOffset = Math.max(-180, Math.min(180, v));
    var m = compassMode === "back" ? "back" : "top"; compassOffs[m] = compassOffset; prefSet(offKey(m), compassOffset);
    if (compassRaw != null) { compassAz = norm(compassRaw + compassOffset); applyOrientation(); updateCompassLine(); updateUserMarker(); }
  }
  /** calibrate: the user points the phone at a known target and taps it on the map; the difference becomes a permanent correction */
  function finishCalibration(lat, lon) {
    calibrating = false; var b = $("rt-cmp-cal"); if (b) b.classList.remove("on");
    if (!loc || compassRaw == null) { if (typeof showToast === "function") showToast("כיול מצפן", "אין מיקום או קריאת חיישן", "warn"); return; }
    var target = bearingTo(loc.lat, loc.lon, lat, lon), off = shortest(compassRaw, target);
    setOffset(off);
    var d = window.RtAssoc ? Math.round(window.RtAssoc.dist(loc.lat, loc.lon, lat, lon)) : 0;
    if (typeof showToast === "function") showToast("כיול מצפן", "תיקון " + (off > 0 ? "+" : "") + off.toFixed(1) + "° נשמר" + (d && d < 150 ? " — היעד קרוב (" + d + " מ׳), שגיאת GPS עלולה להשפיע; עדיף יעד רחוק" : ""));
  }
  window.rtCompassCalPick = function (lat, lon) { if (!calibrating) return false; finishCalibration(lat, lon); return true; };
  /** compass mode keeps the map fixed (north up) so the pointer line sweeps over the geography; rotation is optional */
  function setCompassRotate(on) {
    compassRotate = !!on;
    prefSet("rt_compass_rotate", compassRotate ? "1" : "0");
    var a = $("rt-cmp-rot"); if (a) a.classList.toggle("on", compassRotate);
    if (!compassOn) return;
    if (compassRotate && compassAz != null) { lastBearingSet = 0; applyOrientation(); } else setBearingSmooth(0);
    updateCompassLine(); updateUserMarker();
    if (typeof showToast === "function") showToast("מצפן", compassRotate ? "המפה מסתובבת לפי כיוון ההצבעה (הקו אנכי)" : "המפה קבועה (צפון למעלה) — הקו הכתום נע על המפה לפי כיוון ההצבעה");
  }
  /* ---------- continuous automatic compass calibration while driving ----------
     Every GPS fix is a measurement of the compass error:  z = (true travel direction from the GPS Doppler bearing) - (circular mean of the
     compass readings since the previous fix).  A fix is used only when it is trustworthy:
       - speed >= DRV.MIN_SPEED (the Doppler bearing is meaningless when slow) and the reported bearing accuracy <= DRV.MAX_BEARING_ACC;
       - the car is not turning: gyroscope yaw rate (MEAN over the last second, so vibration averages out) <= DRV.MAX_YAW deg/s AND the GPS bearing changed by at
         most DRV.MAX_DBEARING between consecutive fixes;
       - the magnetic field strength measured by the phone is within DRV.FIELD_LO..HI of the expected strength at this place
         (bridges, tunnels, trains and cars next to you distort it);
       - the compass itself was steady during the second (circular std <= 4 deg) and the pointing axis did not change.
     The measurements feed a one-dimensional Kalman filter (state = offset, process noise = slow drift, measurement noise from the
     reported bearing accuracy + compass jitter). A measurement farther than 3 sigma from the estimate is rejected; only many
     consecutive consistent rejections (the sensor really changed) restart the estimate. The result and its uncertainty are shown. */
  var DRV = { MIN_SPEED: 5, MAX_BEARING_ACC: 6, MAX_YAW: 3, MAX_YAW_PK: 30, MAX_DBEARING: 2, FIELD_LO: 0.8, FIELD_HI: 1.25, GATE: 3, SIGMA_C: 2, Q: 0.005, MIN_N: 3, RESTART: 15 };
  var drive = { on: false };
  var rad = Math.PI / 180;
  function circMean(a, w) { var x = 0, y = 0, W = 0; a.forEach(function (v, i) { var k = w ? w[i] : 1; x += k * Math.cos(v * rad); y += k * Math.sin(v * rad); W += k; }); return { mean: norm(Math.atan2(y, x) / rad), R: Math.hypot(x, y) / (W || 1) }; }
  function circStd(a) { var r = circMean(a).R; return Math.sqrt(-2 * Math.log(Math.max(r, 1e-9))) / rad; }
  function driveStatus(txt) { var ro = $("rt-cmp-readout"); if (ro) ro.textContent = txt; var el = $("rt-map-compass"); if (el && drive.on) el.textContent = "🛣 כיול אוטומטי: " + txt; }
  function driveReset(full) {
    drive.comp = []; drive.yawSum = 0; drive.yawN = 0; drive.yawPk = 0; drive.fMin = null; drive.fMax = null; drive.lastB = null; drive.lastBT = 0; drive.mode = compassMode;
    if (full) { drive.x = compassOffset; drive.P = 400; drive.n = 0; drive.accepted = 0; drive.rej = []; drive.lastT = 0; drive.lastApply = 0; drive.tiltSlow = null; }
  }
  function setDriveCal(on) {
    drive.on = !!on; driveReset(true);
    var b = $("rt-cmp-drive"); if (b) b.classList.toggle("on", drive.on);
    if (drive.on) {
      if (!compassOn) setCompass(true);
      if (typeof showToast === "function") showToast("כיול נסיעה אוטומטי", "סע ישר כשהמכשיר מכוון קדימה. כל שנייה תקינה (מהירות, כיוון GPS, ג׳ירו, שדה מגנטי) מעדכנת את התיקון");
      driveStatus("ממתין לנסיעה…");
    } else { updateCompassLine(); }
  }
  /** compass samples arrive ~10 Hz: collect what the filter needs between two GPS fixes */
  function driveCompassSample(yaw, fr) {
    if (compassRaw == null) return;
    if (typeof compassTilt === "number") {                                                  // the phone was moved/re-seated: its tilt jumps against the slow average
      if (drive.tiltSlow == null) { drive.tiltSlow = compassTilt; drive.tiltFast = compassTilt; }
      drive.tiltFast += 0.3 * (compassTilt - drive.tiltFast); drive.tiltSlow += 0.02 * (compassTilt - drive.tiltSlow);
      if (Math.abs(drive.tiltFast - drive.tiltSlow) > 10) {
        drive.tiltSlow = drive.tiltFast; drive.P = Math.max(drive.P, 100); drive.n = Math.min(drive.n, DRV.MIN_N - 1); drive.rej = []; drive.comp = [];
        driveStatus("הטלפון הוזז — מכייל מחדש…");
      }
    }
    if (drive.mode !== compassMode) { driveReset(true); }                                   // the pointing axis changed: the old estimate does not apply
    drive.comp.push(compassRaw); if (drive.comp.length > 60) drive.comp.shift();
    if (typeof yaw === "number") { drive.yawSum += yaw; drive.yawN++; drive.yawPk = Math.max(drive.yawPk, Math.abs(yaw)); }
    if (typeof fr === "number" && fr > 0) { drive.fMin = drive.fMin == null ? fr : Math.min(drive.fMin, fr); drive.fMax = drive.fMax == null ? fr : Math.max(drive.fMax, fr); }
  }
  function feedDrive(lat, lon, acc, bearing, speed, bearingAcc) {
    var now = Date.now(), comp = drive.comp, yawMean = drive.yawN ? drive.yawSum / drive.yawN : 0, yawPk = drive.yawPk, fMin = drive.fMin, fMax = drive.fMax, lastB = drive.lastB, lastBT = drive.lastBT;
    drive.comp = []; drive.yawSum = 0; drive.yawN = 0; drive.yawPk = 0; drive.fMin = null; drive.fMax = null;                // the next second starts empty
    if (compassRaw == null) { driveStatus("ממתין לחיישן המצפן…"); return; }
    if (typeof bearing !== "number") { driveStatus("אין כיוון מה-GPS"); drive.lastB = null; return; }
    drive.lastB = bearing; drive.lastBT = now;
    if (typeof speed !== "number" || speed < DRV.MIN_SPEED) { driveStatus("ממתין לנסיעה (" + Math.round((speed || 0) * 3.6) + " קמ״ש)…"); return; }
    var sb = (typeof bearingAcc === "number" && bearingAcc > 0) ? bearingAcc : 4;
    if (sb > DRV.MAX_BEARING_ACC) { driveStatus("דיוק כיוון GPS נמוך (±" + sb.toFixed(1) + "°)"); return; }
    if (Math.abs(yawMean) > DRV.MAX_YAW || yawPk > DRV.MAX_YAW_PK) { driveStatus("פנייה (" + yawMean.toFixed(1) + "°/ש׳) — לא נמדד"); return; }
    if (lastB == null || now - lastBT > 3500) { driveStatus("אוסף…"); return; }
    var dB = Math.abs(shortest(lastB, bearing));
    if (dB > Math.max(DRV.MAX_DBEARING, 1.5 * sb)) { driveStatus("הכיוון משתנה (" + dB.toFixed(1) + "°)"); return; }
    if (fMin != null && (fMin < DRV.FIELD_LO || fMax > DRV.FIELD_HI)) { driveStatus("הפרעה מגנטית (שדה " + Math.round(fMin * 100) + "–" + Math.round(fMax * 100) + "%)"); return; }
    if (comp.length < 3) { driveStatus("חיישן המצפן לא מעדכן"); return; }
    var cs = circStd(comp);
    if (cs > 4) { driveStatus("החיישן לא יציב (±" + cs.toFixed(1) + "°)"); return; }
    // measurement
    var z = shortest(circMean(comp).mean, bearing), R = sb * sb + DRV.SIGMA_C * DRV.SIGMA_C + cs * cs;
    var dt = drive.lastT ? Math.min(10, (now - drive.lastT) / 1000) : 0; drive.lastT = now;
    drive.P += DRV.Q * dt;                                                                    // slow drift allowed
    var v = shortest(drive.x, z), S = drive.P + R;
    if (drive.n >= DRV.MIN_N && Math.abs(v) > DRV.GATE * Math.sqrt(S) && Math.abs(v) > 6) {   // outlier
      drive.rej.push(z);
      if (drive.rej.length >= DRV.RESTART && circStd(drive.rej) < 4) { drive.x = circMean(drive.rej).mean; drive.x = shortest(0, drive.x); drive.P = R; drive.n = 0; drive.rej = []; }
      else { if (drive.rej.length > 40) drive.rej.shift(); driveStatus("מדידה חריגה נדחתה (" + z.toFixed(0) + "° מול " + drive.x.toFixed(0) + "°)"); return; }
    } else {
      drive.rej = [];
      if (drive.n === 0) { drive.x = z; drive.P = R; }                                       // first measurement replaces the prior
      else { var K = drive.P / S; drive.x = shortest(0, norm(drive.x + K * v)); drive.P = (1 - K) * drive.P; }
    }
    drive.n++; drive.accepted++;
    var sg = Math.sqrt(drive.P);
    if (drive.n >= DRV.MIN_N) {
      if (Math.abs(drive.x - compassOffset) >= 0.2 && now - drive.lastApply >= 1500) { drive.lastApply = now; setOffset(drive.x); }
      driveStatus("✓ תיקון " + (drive.x > 0 ? "+" : "") + drive.x.toFixed(1) + "° ±" + sg.toFixed(1) + "° · " + drive.n + " מדידות");
    } else driveStatus("אוסף מדידות (" + drive.n + "/" + DRV.MIN_N + ")…");
  }
  function destPoint(lat, lon, az, d) {
    var R = 6371000, br = az * Math.PI / 180, la1 = lat * Math.PI / 180, lo1 = lon * Math.PI / 180, dr = d / R;
    var la2 = Math.asin(Math.sin(la1) * Math.cos(dr) + Math.cos(la1) * Math.sin(dr) * Math.cos(br));
    var lo2 = lo1 + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(la1), Math.cos(dr) - Math.sin(la1) * Math.sin(la2));
    return [la2 * 180 / Math.PI, lo2 * 180 / Math.PI];
  }
  /** the line from the current position along the pointing direction, long enough to cross the whole visible map */
  function updateCompassLine() {
    var el = $("rt-map-compass");
    if (!map) return;
    if (!compassOn || compassAz == null || !loc) {
      if (compassLine) { map.removeLayer(compassLine); compassLine = null; }
      if (el) el.textContent = compassOn ? "🧭 ממתין לחיישן / מיקום…" : "";
      return;
    }
    var b = map.getBounds(), diag = window.RtAssoc ? window.RtAssoc.dist(b.getSouth(), b.getWest(), b.getNorth(), b.getEast()) : 5000;
    var len = Math.min(600000, Math.max(300, diag * 1.3)), end = destPoint(loc.lat, loc.lon, compassAz, len), pts = [[loc.lat, loc.lon], end];
    if (!compassLine) compassLine = L.polyline(pts, { color: "#f59e0b", weight: 3, opacity: 0.95, dashArray: "12 7", interactive: false }).addTo(map);
    else compassLine.setLatLngs(pts);
    var txt = "🧭 " + Math.round(compassAz) + "° " + compassName(compassAz) + (compassMode === "back" ? " (גב המכשיר)" : "") +
      (compassOffset ? " · תיקון " + (compassOffset > 0 ? "+" : "") + compassOffset.toFixed(1) + "°" : "") + (compassAcc >= 0 && compassAcc < 2 ? " ⚠️ חיישן לא מכוייל" : "");
    if (drive.on) return;                                  // the drive calibration shows its own progress in these labels
    if (el) el.textContent = txt;
    var pl = $("rt-cmp-readout"); if (pl) pl.textContent = Math.round(compassAz) + "° " + (compassOffset ? "(תיקון " + (compassOffset > 0 ? "+" : "") + compassOffset.toFixed(1) + "°)" : "");
  }
  window.onCompass = function (az, tilt, mode, acc, yaw, fieldRatio) {
    var nm = mode === "back" ? "back" : "top";
    if (nm !== (compassMode === "back" ? "back" : "top") || compassMode === "") compassOffset = compassOffs[nm];     // the pointing axis changed: use its own correction
    compassRaw = norm(az); compassAz = norm(az + compassOffset);          // sensor azimuth + the user's calibration correction
    compassTilt = tilt; compassMode = mode || ""; compassAcc = typeof acc === "number" ? acc : -1;
    if (drive.on) driveCompassSample(yaw, fieldRatio);
    if (!compassOn) return;
    applyOrientation(); updateCompassLine(); updateUserMarker();
    if (autoCenter && Date.now() - lastCompassCenter > 250) { lastCompassCenter = Date.now(); centerOnUser(false); }
  };
  // browser fallback (no native sensor): W3C device orientation -> same top-edge / back-of-device logic
  function onDeviceOrientation(e) {
    if (e.alpha == null) return;
    var d = Math.PI / 180, ca = Math.cos(e.alpha * d), sa = Math.sin(e.alpha * d), cb = Math.cos((e.beta || 0) * d), sb = Math.sin((e.beta || 0) * d), cg = Math.cos((e.gamma || 0) * d), sg = Math.sin((e.gamma || 0) * d);
    var yE = -sa * cb, yN = ca * cb, yU = sb, zE = ca * sg + sa * sb * cg, zN = sa * sg - ca * sb * cg;
    var back = yU > 0.82, E = back ? -zE : yE, N = back ? -zN : yN;
    var az = e.webkitCompassHeading != null ? e.webkitCompassHeading : norm(Math.atan2(E, N) * 180 / Math.PI);
    window.onCompass(az, Math.asin(Math.max(-1, Math.min(1, yU))) * 180 / Math.PI, back ? "back" : "top", 3);
  }
  function setCompass(on) {
    compassOn = !!on;
    var b = $("rt-map-compass-btn");
    if (b) b.className = "px-2 py-1 rounded font-bold border " + (compassOn ? "bg-amber-600 text-white border-amber-400" : "bg-slate-800 text-slate-300 border-slate-700");
    if (compassOn) {
      var ok = true;
      if (window.AndroidModem && window.AndroidModem.setCompass) ok = window.AndroidModem.setCompass(true);
      else if (window.DeviceOrientationEvent) {
        devHandler = onDeviceOrientation;
        window.addEventListener("deviceorientationabsolute", devHandler, true);
        window.addEventListener("deviceorientation", devHandler, true);
      } else ok = false;
      if (!ok) { compassOn = false; if (b) b.className = "px-2 py-1 rounded font-bold border bg-slate-800 text-slate-300 border-slate-700"; if (typeof showToast === "function") showToast("מצפן", "לא נמצא חיישן מצפן במכשיר", "warn"); return; }
      if (!autoCenter) setAuto(true, true, true);                          // keep the position on screen; the zoom is left as is
      if (!compassRotate) setBearingSmooth(0);                             // fixed map: only the line moves
      if (typeof showToast === "function") showToast("מצפן", compassRotate ? "המפה מסתובבת לפי כיוון ההצבעה, והקו הכתום יוצא ממיקומך" : "הקו הכתום יוצא ממיקומך בכיוון ההצבעה של המכשיר ונע על המפה (הכפתור ↻ סובב מסובב את המפה)");
    } else {
      if (window.AndroidModem && window.AndroidModem.setCompass) window.AndroidModem.setCompass(false);
      if (devHandler) { window.removeEventListener("deviceorientationabsolute", devHandler, true); window.removeEventListener("deviceorientation", devHandler, true); devHandler = null; }
      if (compassLine) { map.removeLayer(compassLine); compassLine = null; }
      var el = $("rt-map-compass"); if (el) el.textContent = "";
      if (!autoCenter || heading == null) setBearingSmooth(0); else setBearingSmooth(norm(-heading));
    }
    updateUserMarker();
    syncMapBar();
    var cp = $("rt-cmp-panel"); if (cp) cp.style.display = compassOn ? "block" : "none";
    if (!compassOn) { calibrating = false; if (drive.on) setDriveCal(false); }
  }

  function setAuto(on, quiet, keepZoom) {
    autoCenter = !!on;
    var b = $("rt-map-auto");
    if (b) {
      b.textContent = "מירכוז אוטומטי: " + (autoCenter ? "דולק · כיוון נסיעה" : "כבוי");
      b.className = "px-2 py-1 rounded font-bold border " + (autoCenter
        ? "bg-emerald-600 text-white border-emerald-400" : "bg-slate-800 text-slate-300 border-slate-700");
    }
    if (map) {
      if (autoCenter) {
        if (!keepZoom && map.getZoom() < 16 && loc) map.setZoom(17, { animate: false });        // navigation-style zoom
        if (loc) centerOnUser(false);
        if (upHeading() != null) setBearingSmooth(norm(-upHeading()));
      } else if (!compassOn) {
        setBearingSmooth(0);                                                       // back to north-up
      }
    }
    syncMapBar();
    if (!quiet && typeof showToast === "function") showToast("מפה", autoCenter ? "מירכוז אוטומטי דולק — המפה מסתובבת לפי כיוון הנסיעה" : "מירכוז אוטומטי כבוי — צפון למעלה");
  }
  function centerOnUser(zoomIn) {
    if (!map || !loc) return;
    // never pan while a station popup is open, so the details stay readable
    if (openIdx != null && !zoomIn) return;
    var z = zoomIn ? Math.max(map.getZoom(), 15) : map.getZoom(), tgt = [loc.lat, loc.lon];
    var upH = upHeading();
    if ((autoCenter || compassOn) && upH != null && canRotate()) {
      // keep the vehicle in the lower part of the screen (more road ahead), like a navigation app
      var mpp = 40075016.686 * Math.cos(loc.lat * Math.PI / 180) / (256 * Math.pow(2, z)), ahead = map.getSize().y * 0.22 * mpp, h = upH * Math.PI / 180;
      tgt = [loc.lat + ahead * Math.cos(h) / 111320, loc.lon + ahead * Math.sin(h) / (111320 * Math.cos(loc.lat * Math.PI / 180))];
    }
    map.setView(tgt, z, { animate: !((autoCenter || compassOn) && canRotate()) });
  }

  /* ------------------------ modem data per station ------------------------ */
  function currentGroupKey() {
    var st = window.state; if (!st) return null;
    var sc = st.servingCell || {}, m = /(\d{3})-?(\d{2,3})/.exec(String(sc.plmn || ""));
    var valid = function (v) { return v !== undefined && v !== null && v !== "---" && v !== ""; };
    if (!m || !valid(sc.tech)) return null;
    var site = valid(sc.gnb) ? "e" + sc.gnb : (valid(sc.pci) ? "p" + sc.pci + "@" + sc.arfcn : null);
    return site ? sc.tech + "|" + m[1] + "-" + m[2] + "|" + site : null;
  }
  function chip(conf) {
    return '<span style="display:inline-block;padding:0 6px;border-radius:9px;color:#fff;font-size:11px;background:' + CONF_COLOR[conf.level] +
      '">רמת סמך ' + CONF_LABEL[conf.level] + " " + conf.pct + "%</span>";
  }
  function groupHtml(g, live) {
    var c = g.best.conf, ev = g.best.ev, pcis = Object.keys(g.pcis), bands = Object.keys(g.bands);
    var avg = function (s, n) { return n ? s / n : null; };
    var line = function (label, val, unit) { return val == null ? "" : "<div>" + label + ": <b><bdi dir=\"ltr\">" + f1(val) + "</bdi></b> " + unit + "</div>"; };
    var h = '<div style="border:1px solid #cbd5e1;border-radius:6px;padding:4px 6px;margin:4px 0">';
    h += "<div><b>" + esc(g.tech) + "</b> " + esc(bands.join("/")) + (g.gnb != null ? " · eNB " + esc(g.gnb) : "") +
      (pcis.length ? " · PCI " + esc(pcis.join(",")) : "") + "</div>";
    h += '<div style="margin:2px 0">נתוני קליטה מהמודם · ' + chip(c) + "</div>";
    if (live) h += '<div style="color:#16a34a">● מחובר כעת' + (typeof live.rsrp === "number" ? " · RSRP " + f1(live.rsrp) + " dBm" : "") + "</div>";
    h += line("RSRP ממוצע", g.sRsrp / g.N, "dBm") + '<div style="color:#475569">טווח <bdi dir="ltr">' + f1(g.mn) + "</bdi> עד <bdi dir=\"ltr\">" + f1(g.mx) + "</bdi> dBm</div>";
    h += line("RSRQ ממוצע", avg(g.sRsrq, g.nRsrq), "dB") + line("SINR ממוצע", avg(g.sSinr, g.nSinr), "dB") + line("RSSI ממוצע", avg(g.sRssi, g.nRssi), "dBm");
    h += '<div style="color:#475569">' + g.N + " דגימות ב-" + g.pts.length + " מיקומים · נראה לאחרונה " + new Date(g.last).toLocaleDateString("he-IL") + "</div>";
    var why = [];
    why.push("כיסוי זוויתי " + Math.round(ev.cover * 100) + "%");
    why.push(ev.spreadOk ? "מתאם RSRP↔מרחק " + (Math.round(ev.corr * 100) / 100) : "טווח מרחקים צר");
    if (ev.T != null) why.push("התאמת TA " + Math.round(ev.T * 100) + "%");
    why.push("הקריאה החזקה ב-" + Math.round(ev.dStrong) + " מ׳ מהתחנה");
    if (g.alts && g.alts.length) why.push(g.alts.length + " חלופות סבירות");
    h += '<div style="color:#64748b;font-size:11px">' + esc(why.join(" · ")) + "</div>";
    if (c.caps.length) h += '<div style="color:#b45309;font-size:11px">⚠ ' + esc(c.caps.join("; ")) + "</div>";
    return h + "</div>";
  }
  function popupHtml(row, idx) {
    var d = data();
    var rows = [
      ["חברה", d.companies[f(row, "company")]], ["מס' אתר", f(row, "siteNo")],
      ["כתובת", [f(row, "city"), f(row, "address")].filter(Boolean).join(", ")], ["סוג אתר", d.types[f(row, "type")]],
      ["טכנולוגיות (דור)", f(row, "gens")], ["היתר הקמה", f(row, "buildPermit")], ["היתר הפעלה", f(row, "opPermit")],
      ["בדיקה תקופתית אחרונה", f(row, "lastTest")], ["היתר קרינה", f(row, "radPermit")],
      ["עוצמה מרבית תיאורטית", f(row, "powerUWcm2") == null ? "" : f(row, "powerUWcm2") + " µW/סמ״ר"],
      ["תוצאה מרבית מסף הבריאות", f(row, "pctOfLimit") == null ? "" : f(row, "pctOfLimit") + "%"],
      ["נקודת מדידה", f(row, "maxPoint")],
      ["מרחק ממני", loc ? Math.round(map.distance([loc.lat, loc.lon], [f(row, "lat"), f(row, "lon")])) + " מ׳" : ""]
    ];
    var html = '<div dir="rtl" style="font:12px/1.5 sans-serif;min-width:230px;max-width:290px;max-height:60vh;overflow:auto">';
    var groups = assoc && assoc.bySite[idx];
    if (groups && groups.length) {
      var ck = currentGroupKey(), rf = (window.state && window.state.rf) || {};
      html += '<div style="background:#ecfdf5;border:1px solid #6ee7b7;border-radius:6px;padding:2px 6px;margin-bottom:4px"><b>📶 נתוני קליטה מהמודם (מצטבר)</b>';
      groups.forEach(function (g) { html += groupHtml(g, g.key === ck ? rf : null); });
      html += '<div style="font-size:11px"><a href="#" data-explain="1" style="color:#0369a1">איך מחושב השיוך?</a></div></div>';
    }
    rows.forEach(function (r) { if (r[1] === "" || r[1] == null) return; html += "<div><b>" + esc(r[0]) + ":</b> " + esc(r[1]) + "</div>"; });
    ["buildDoc:מסמך הקמה", "opDoc:מסמך הפעלה"].forEach(function (x) {
      var p = x.split(":"), v = f(row, p[0]);
      if (v) html += '<div><a href="#" data-doc="http://documents.sviva.gov.il/' + esc(v) + '" style="color:#0369a1">' + p[1] + " (PDF)</a></div>";
    });
    var nb = 'style="padding:1px 6px;border:1px solid #94a3b8;border-radius:6px;background:#f1f5f9;font-size:11px;margin:2px 2px 0 0"';
    html += '<div data-pt="' + row[0] + "," + row[1] + '"><button data-nav="waze" ' + nb + '>🚗 Waze</button><button data-nav="gmaps" ' + nb + '>🗺️ Google</button><button data-nav="share" ' + nb + ">📤 שתף</button></div>";
    return html + '<div style="color:#64748b;margin-top:4px">מקור: המשרד להגנת הסביבה (data.gov.il)</div></div>';
  }

  /* ------------------------------ markers ------------------------------ */
  function styleFor(idx) {
    var row = data().rows[idx], gs = assoc && assoc.bySite[idx];
    var base = { radius: map.getZoom() >= 14 ? 7 : 5, color: "#0f172a", weight: 1, fillColor: COLORS[row[2] % COLORS.length], fillOpacity: 0.9 };
    if (gs && gs.length) {
      var best = gs[0].best.conf;
      base.color = CONF_COLOR[best.level]; base.weight = 3; base.radius += 3;
    }
    return base;
  }
  function restyleAll() {
    if (!map || !data()) return;
    Object.keys(markers).forEach(function (k) { markers[k].setStyle(styleFor(+k)); markers[k].setRadius(styleFor(+k).radius); });
  }
  function refreshAntennas() {
    var d = data();
    if (!map || !d || !antLayer) return;
    var show = $("rt-map-show-ant"), info = $("rt-map-info");
    var want = {}, total = 0, CAP = 3500;
    if ((show && !show.checked) || map.getZoom() < 10) {
      if (info) info.textContent = map.getZoom() < 10 && (!show || show.checked) ? "התקרב כדי לראות תחנות" : "";
    } else {
      var comp = $("rt-map-company").value, ci = comp === "" ? -1 : Number(comp);
      var onlyAssoc = $("rt-map-only-assoc") && $("rt-map-only-assoc").checked;
      var b = map.getBounds().pad(0.1), n = 0;
      for (var i = 0; i < d.rows.length; i++) {
        var r = d.rows[i];
        if (ci >= 0 && r[2] !== ci) continue;
        if (!b.contains([r[0], r[1]])) continue;
        if (onlyAssoc && !(assoc && assoc.bySite[i])) continue;
        total++;
        if (n >= CAP && i !== openIdx) continue;
        n++; want[i] = true;
      }
      if (info) info.textContent = "תחנות בתצוגה: " + total + (total > CAP ? " (מוצגות " + CAP + ", התקרב)" : "") +
        (assoc ? " · עם נתוני קליטה: " + Object.keys(assoc.bySite).length : "");
    }
    if (openIdx != null && markers[openIdx]) want[openIdx] = true;   // an open popup is never removed
    if (forceIdx != null) want[forceIdx] = true;
    Object.keys(markers).forEach(function (k) { if (!want[k]) { antLayer.removeLayer(markers[k]); delete markers[k]; } });
    Object.keys(want).forEach(function (k) {
      if (markers[k]) return;
      var idx = +k, st = styleFor(idx), m = L.circleMarker([d.rows[idx][0], d.rows[idx][1]], st);
      m.bindPopup(function () { return popupHtml(d.rows[idx], idx); }, { maxWidth: 300, autoPanPadding: [10, 60], closeOnClick: false });
      m.on("click", function () {
        window.__rtStationClickAt = Date.now();
        var rw = d.rows[idx];
        if (window.rtCompassCalPick && window.rtCompassCalPick(rw[0], rw[1])) { setTimeout(function () { map.closePopup(); }, 0); return; }
        if (window.rtToolPick && window.rtToolPick({ lat: rw[0], lng: rw[1] }, d.companies[rw[2]] + " · " + [rw[4], rw[5]].filter(Boolean).join(", "))) { setTimeout(function () { map.closePopup(); }, 0); return; }
        if (window.rtLinkStationPick && window.rtLinkStationPick(rw[0], rw[1], d.companies[rw[2]] + " · " + [rw[4], rw[5]].filter(Boolean).join(", "))) setTimeout(function () { map.closePopup(); }, 0);
      });
      m.on("popupopen", function () { openIdx = idx; });
      m.on("popupclose", function () { if (openIdx === idx) openIdx = null; if (forceIdx === idx) forceIdx = null; });
      antLayer.addLayer(m); markers[idx] = m;
    });
  }

  /* --------------------- accumulated observations -> stations --------------------- */
  function obsRows() {
    try {
      if (window.AndroidModem && window.AndroidModem.getCellObs) return JSON.parse(window.AndroidModem.getCellObs()) || [];
      if (window.CellObs) return window.CellObs.rows();
    } catch (e) {}
    return [];
  }
  function recompute() {
    var d = data();
    if (!d || !window.RtAssoc) return;
    try {
      assoc = window.RtAssoc.associate(obsRows(), d); assocTs = Date.now();
      if (map) {
        restyleAll(); refreshAntennas();
        if (openIdx != null && markers[openIdx] && markers[openIdx].isPopupOpen()) markers[openIdx].getPopup().setContent(popupHtml(d.rows[openIdx], openIdx));
        updateLink(true);
      }
    } catch (e) { if (window.console) console.error("assoc", e); }
  }

  var lastLink = 0, linkLine = null, linkRing = null, lastLinkIdx = null;
  function updateLink(force) {
    var now = Date.now();
    if (!force && now - lastLink < 1500) return;
    lastLink = now;
    var el = $("rt-map-link"), d = data();
    if (!el || !d) return;
    var key = currentGroupKey(), g = null;
    if (assoc && key) g = assoc.groups.filter(function (x) { return x.key === key; })[0];
    if (!g || !g.best) {
      el.textContent = key ? "🔗 אין עדיין מדידות מצטברות מספיקות לתא הנוכחי — נדרשת הליכה/נסיעה סביב התחנה" : "🔗 ממתין לנתוני תא ולמיקום…";
      if (linkLine) { map.removeLayer(linkLine); map.removeLayer(linkRing); linkLine = linkRing = null; lastLinkIdx = null; }
      return;
    }
    var row = d.rows[g.best.idx], c = g.best.conf;
    el.innerHTML = '🔗 תחנה משוערת לתא הנוכחי: <b>' + esc(d.companies[row[2]]) + "</b> · " + esc([row[4], row[5]].filter(Boolean).join(", ")) +
      (loc ? " · " + Math.round(window.RtAssoc.dist(loc.lat, loc.lon, row[0], row[1])) + " מ׳ ממני" : "") + " · " + chip(c) +
      " · " + g.N + " דגימות ב-" + g.pts.length + " מיקומים";
    if (!map) return;
    var ll = [row[0], row[1]];
    if (!linkRing) {
      linkRing = L.circleMarker(ll, { radius: 14, color: "#f97316", weight: 3, fill: false, interactive: false }).addTo(map);
      linkLine = L.polyline([], { color: "#f97316", weight: 2, dashArray: "6 6", interactive: false }).addTo(map);
    }
    linkRing.setLatLng(ll);
    linkLine.setLatLngs(loc ? [[loc.lat, loc.lon], ll] : []);
    lastLinkIdx = g.best.idx;
  }
  window.rtMapLinkUpdate = function () { updateLink(false); };

  /* --------------------------------- build --------------------------------- */
  var EXPLAIN = "השיוך של נתוני המודם לתחנה פיזית הוא הערכה סטטיסטית, לא התאמת מזהים: מאגר gov.il אינו כולל Cell-ID או PCI, ו-Android אינו מדווח מיקום תחנה.\n\n" +
    "איך זה מחושב:\n1. כל מדידה (עם מיקום GPS) נשמרת לצמיתות במאגר מצטבר לפי תא (טכנולוגיה, מפעיל, eNB) ומקום (~22 מ׳). המאגר לא נמחק בכפתור 'נקה'.\n" +
    "2. לכל תא נבחרות תחנות מועמדות של אותו מפעיל ואותו דור באזור המדידות.\n" +
    "3. כל מועמדת נבדקת: האם עוצמת הקליטה יורדת עם המרחק ממנה (רגרסיה של RSRP מול log המרחק), האם הקריאות החזקות ביותר קרובות אליה, ובתאי LTE האם Timing Advance תואם למרחק.\n" +
    "4. נבחרת המועמדת עם ההתאמה הטובה ביותר. רמת הסמך מחושבת מכמות המיקומים, מהכיסוי הזוויתי סביב התחנה (מדידות מכל הכיוונים), איכות ההתאמה, ופער מהמועמדת הבאה.\n\n" +
    "ככל שמצטברות מדידות ממקומות שונים סביב התחנה, רמת הסמך מתעדכנת. מדידה ממקום אחד בלבד תישאר ברמת סמך נמוכה.";

  function build() {
    if (built) return;
    var host = $("rt-map");
    if (!host) return;
    if (typeof L === "undefined") { host.innerHTML = '<div style="padding:12px;color:#94a3b8">ספריית המפה לא נטענה</div>'; return; }
    built = true;
    map = L.map(host, { zoomControl: true, preferCanvas: true, minZoom: 6, maxZoom: 19, rotate: !!L.Map.prototype.setBearing, bearing: 0, touchRotate: false, rotateControl: false }).setView([31.8, 35.0], 8);
    // base map sources: OpenStreetMap first, CARTO as an automatic fallback when OSM refuses the requests
    var SOURCES = {
      osm: { url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", attr: "© OpenStreetMap" },
      carto: { url: "https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png", attr: "© OpenStreetMap © CARTO" }
    };
    var srcId = "osm";
    srcId = prefGet("rt_map_source") === "carto" ? "carto" : "osm";
    var tl = L.tileLayer(SOURCES[srcId].url, { maxZoom: 19, attribution: SOURCES[srcId].attr }).addTo(map);
    window.rtMapSource = function () { return srcId; };
    function setSource(id, auto) {
      if (!SOURCES[id] || id === srcId) return;
      srcId = id;
      prefSet("rt_map_source", id);
      tl.setUrl(SOURCES[id].url);
      map.attributionControl.removeAttribution(SOURCES[id === "osm" ? "carto" : "osm"].attr);
      map.attributionControl.addAttribution(SOURCES[id].attr);
      var sel = $("rt-map-source"); if (sel) sel.value = id;
      if (auto && typeof showToast === "function") showToast("מפה", "מקור המפה הוחלף אוטומטית ל-CARTO (OpenStreetMap לא זמין)", "warn");
    }
    var selSrc = $("rt-map-source");
    if (selSrc) { selSrc.value = srcId; selSrc.addEventListener("change", function () { setSource(selSrc.value, false); }); }
    // when connectivity changes, reload the tiles: live ones when back online, cached ones when offline
    window.rtMapNetChanged = function () { try { tl.redraw(); } catch (e) {} };
    var tErr = 0, tOk = 0, lastHint = 0;
    tl.on("tileerror", function () { tErr++; });
    tl.on("tileload", function () { tOk++; });
    tl.on("loading", function () { tErr = 0; tOk = 0; });
    tl.on("load", function () {
      var online = window.state && window.state.online !== false;
      if (tErr >= 4 && tOk === 0 && online && srcId === "osm") { setSource("carto", true); return; }   // OSM refused: switch source
      if (tErr >= 4 && tOk === 0 && Date.now() - lastHint > 60000) {
        lastHint = Date.now();
        if (typeof showToast === "function") showToast("מפה", "אין אריחי מפה שמורים לאזור (אופליין). הורד אזור ב-📥 אופליין כשיש רשת.", "warn");
      }
    });
    antLayer = L.layerGroup().addTo(map);
    // the map element changes height when tool panels open/close or the map is enlarged: keep Leaflet's cached size in sync
    // always-visible buttons on the map itself: enlarge, compass, auto-center
    var Bar = L.Control.extend({
      options: { position: "topright" },
      onAdd: function () {
        var c = L.DomUtil.create("div", "leaflet-bar rt-mapbar");
        [["rt-mb-full", "⤢", "הגדל / הקטן את המפה", function () { toggleFull(); }],
         ["rt-mb-compass", "🧭", "מצפן — סיבוב המפה לפי כיוון ההצבעה של המכשיר", function () { setCompass(!compassOn); }],
         ["rt-mb-auto", "🎯", "מירכוז אוטומטי וסיבוב לפי כיוון הנסיעה", function () { setAuto(!autoCenter); }]].forEach(function (d) {
          var a = L.DomUtil.create("a", "", c); a.id = d[0]; a.href = "#"; a.title = d[2]; a.setAttribute("role", "button"); a.textContent = d[1];
          L.DomEvent.on(a, "click", function (e) { L.DomEvent.stop(e); d[3](); });
        });
        L.DomEvent.disableClickPropagation(c);
        return c;
      }
    });
    new Bar().addTo(map);
    // compass calibration panel (visible only while the compass is on)
    var Cmp = L.Control.extend({
      options: { position: "bottomleft" },
      onAdd: function () {
        var c = L.DomUtil.create("div", "leaflet-bar rt-mapbar rt-cmpbar"); c.id = "rt-cmp-panel"; c.style.display = "none";
        var row = function (id, txt, title, fn) { var a = L.DomUtil.create("a", "", c); a.id = id; a.href = "#"; a.title = title; a.textContent = txt; L.DomEvent.on(a, "click", function (e) { L.DomEvent.stop(e); fn(); }); return a; };
        var ro = L.DomUtil.create("span", "", c); ro.id = "rt-cmp-readout"; ro.className = "rt-cmp-readout";
        row("rt-cmp-minus", "−1°", "תיקון −1°", function () { setOffset(compassOffset - 1); });
        row("rt-cmp-plus", "+1°", "תיקון +1°", function () { setOffset(compassOffset + 1); });
        row("rt-cmp-cal", "🎯 כייל", "כייל: כוון את המכשיר ליעד ידוע ולחץ עליו במפה", function () {
          calibrating = !calibrating; var a = $("rt-cmp-cal"); if (a) a.classList.toggle("on", calibrating);
          if (typeof showToast === "function") showToast("כיול מצפן", calibrating ? "כוון את המכשיר אל יעד ידוע (עדיף רחוק, ולא קרוב מ-150 מ׳) ולחץ עליו על המפה או על תחנה" : "הכיול בוטל");
        });
        row("rt-cmp-reset", "↺", "אפס תיקון", function () { setOffset(0); });
        row("rt-cmp-drive", "🛣 נסיעה", "כיול אוטומטי רציף לפי כיוון ה-GPS בנסיעה", function () { setDriveCal(!drive.on); });
        var rot = row("rt-cmp-rot", "↻ סובב", "סיבוב המפה לפי כיוון ההצבעה (כבוי: המפה קבועה והקו נע עליה)", function () { setCompassRotate(!compassRotate); });
        if (compassRotate) rot.classList.add("on");
        L.DomEvent.disableClickPropagation(c);
        return c;
      }
    });
    new Cmp().addTo(map);
    map.on("click", function (e) { if (calibrating && Date.now() - (window.__rtStationClickAt || 0) > 100) finishCalibration(e.latlng.lat, e.latlng.lng); });
    if (window.ResizeObserver) {
      var rsT = null;
      new ResizeObserver(function () { clearTimeout(rsT); rsT = setTimeout(function () { try { map.invalidateSize({ animate: false }); } catch (e) {} }, 60); }).observe(host);
    }

    var d = data();
    if (d) {
      var sel = $("rt-map-company"), leg = $("rt-map-legend");
      d.companies.forEach(function (c, i) {
        var o = document.createElement("option"); o.value = i; o.textContent = c; sel.appendChild(o);
        leg.insertAdjacentHTML("beforeend", '<span><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:' +
          COLORS[i % COLORS.length] + ';margin-left:3px"></span>' + esc(c) + "</span>");
      });
      leg.insertAdjacentHTML("beforeend", '<span>טבעת: <span style="color:#16a34a">●</span> סמך גבוה <span style="color:#f59e0b">●</span> בינוני <span style="color:#ef4444">●</span> נמוך (יש נתוני קליטה מהמודם)</span>');
      leg.insertAdjacentHTML("beforeend", "<span>" + esc(d.source) + " (" + d.count + ")</span>");
    }
    ["rt-map-company", "rt-map-show-ant", "rt-map-only-assoc"].forEach(function (id) { var e = $(id); if (e) e.addEventListener("change", refreshAntennas); });
    $("rt-map-auto").addEventListener("click", function () { setAuto(!autoCenter); });
    var cb = $("rt-map-compass-btn"); if (cb) cb.addEventListener("click", function () { setCompass(!compassOn); });
    var fb = $("rt-map-full"); if (fb) fb.addEventListener("click", function () { toggleFull(); });
    ["rt-float-exit"].forEach(function (id) { var e = $(id); if (e) e.addEventListener("click", function () { toggleFull(false); }); });
    var fc = $("rt-float-compass"); if (fc) fc.addEventListener("click", function () { setCompass(!compassOn); });
    var fa = $("rt-float-auto"); if (fa) fa.addEventListener("click", function () { setAuto(!autoCenter); });
    var fg = $("rt-float-go"); if (fg) fg.addEventListener("click", function () { var g = $("rt-link-go"); if (g) g.click(); });
    $("rt-map-center-now").addEventListener("click", function () {
      if (loc) centerOnUser(true); else if (typeof showToast === "function") showToast("מפה", "ממתין למיקום GPS...", "warn");
    });
    var ex = $("rt-map-explain"); if (ex) ex.addEventListener("click", function () { alert(EXPLAIN); });
    map.on("moveend", function () { refreshAntennas(); updateCompassLine(); });
    map.on("zoomend", function () { restyleAll(); refreshAntennas(); });
    map.on("dragstart", function () { if (autoCenter) setAuto(false); });
    map.on("popupopen", function (e) {
      var el = e.popup.getElement(); if (!el) return;
      el.querySelectorAll("a[data-doc]").forEach(function (a) {
        a.addEventListener("click", function (ev) {
          ev.preventDefault();
          var u = a.getAttribute("data-doc");
          if (window.AndroidModem && window.AndroidModem.openUrl) window.AndroidModem.openUrl(u); else window.open(u, "_blank");
        });
      });
      el.querySelectorAll("button[data-nav]").forEach(function (b) {
        b.addEventListener("click", function (ev) {
          ev.stopPropagation();
          var c = b.parentNode.getAttribute("data-pt").split(","), pt = { lat: parseFloat(c[0]), lon: parseFloat(c[1]), name: "אנטנה סלולרית" };
          if (!window.rtPlaces) return;
          var a = b.getAttribute("data-nav"); if (a === "share") window.rtPlaces.share(pt); else window.rtPlaces.openIn(a, pt);
        });
      });
      el.querySelectorAll("a[data-explain]").forEach(function (a) { a.addEventListener("click", function (ev) { ev.preventDefault(); alert(EXPLAIN); }); });
    });
    setAuto(false, true);
    if (loc) { drawUser(); centerOnUser(true); }
    recompute();
    refreshAntennas();
    if (window.rtTools) window.rtTools.attach();
    if (window.rtPlaces) window.rtPlaces.attach();
  }

  function meIcon() {
    var hd = (compassOn && compassAz != null) ? compassAz : heading;
    var rot = hd == null ? null : norm(hd + curBearing);   // direction the map shows as "up" is -curBearing   // marker stays upright (rotateWithView:false), the arrow shows the heading
    return L.divIcon({ className: "", iconSize: [34, 34], iconAnchor: [17, 17],
      html: '<div class="rt-me">' + (rot == null ? "" : '<div class="rt-me-arrow" style="transform:rotate(' + rot + 'deg)"></div>') + '<div class="rt-me-dot"></div></div>' });
  }
  function updateUserMarker() { if (userMarker) userMarker.setIcon(meIcon()); }
  function drawUser() {
    if (!map || !loc) return;
    var ll = [loc.lat, loc.lon];
    if (!userMarker) {
      accCircle = L.circle(ll, { radius: loc.acc || 30, color: "#3b82f6", weight: 1, fillOpacity: 0.12, interactive: false }).addTo(map);
      // bubblingMouseEvents: a tap on "my location" must still reach the map (to pick a reference / link point there)
      userMarker = L.marker(ll, { icon: meIcon(), rotateWithView: false, zIndexOffset: 500 }).addTo(map);
      userMarker.on("click", function (e) {
        window.__rtStationClickAt = Date.now();
        if (window.rtToolPick && window.rtToolPick(e.latlng, "המיקום שלי")) setTimeout(function () { map.closePopup(); }, 0);
      });
      userMarker.bindPopup(function () {
        var st = window.state || {}, sc = st.servingCell || {}, rf = st.rf || {};
        var v = function (x, u) { return typeof x === "number" ? x + " " + u : ""; };
        return '<div dir="rtl" style="font:12px/1.5 sans-serif"><b>המיקום שלי</b><br>' + esc((sc.tech || "") + " " + (sc.band || "")) +
          "<br>PCI: " + esc(sc.pci === "---" ? "" : sc.pci) + " | TAC: " + esc(sc.tac === "---" ? "" : sc.tac) +
          "<br>RSRP: " + v(rf.rsrp, "dBm") + " | RSSI: " + v(rf.rssi, "dBm") + "<br>דיוק: " + Math.round(loc.acc || 0) + " מ׳" +
          (heading == null ? "" : "<br>כיוון: " + Math.round(heading) + "°") + "</div>";
      });
    } else {
      userMarker.setLatLng(ll); accCircle.setLatLng(ll); accCircle.setRadius(loc.acc || 30); updateUserMarker();
    }
  }

  window.onRealLocation = function (lat, lon, acc, bearingDev, speed, bearingAcc) {
    if (typeof lat === "object" && lat) { acc = lat.acc; lon = lat.lon; bearingDev = lat.bearing; speed = lat.speed; lat = lat.lat; }
    if (typeof lat !== "number" || typeof lon !== "number") return;
    var first = !loc;
    loc = { lat: lat, lon: lon, acc: acc, speed: speed };
    window.rtLastLocation = loc;
    updateHeading(lat, lon, bearingDev, speed);
    if (drive.on) feedDrive(lat, lon, acc, bearingDev, speed, bearingAcc);
    if (!map) return;
    drawUser();
    updateCompassLine();
    if (first) centerOnUser(true); else if (autoCenter) { applyOrientation(); centerOnUser(false); }
  };

  if (!window.AndroidModem && navigator.geolocation) {
    try {
      navigator.geolocation.watchPosition(function (p) { window.onRealLocation(p.coords.latitude, p.coords.longitude, p.coords.accuracy, p.coords.heading, p.coords.speed); },
        function () {}, { enableHighAccuracy: true, maximumAge: 1000 });
    } catch (e) {}
  }

  // accumulated data changes slowly: refresh the station links every 30 s while the map is visible
  setInterval(function () {
    var v = $("view-map");
    if (map && v && !v.classList.contains("hidden") && !document.hidden) recompute();
  }, 30000);

  // clipboard: native bridge first (works inside the WebView), then the browser API
  window.rtCopyText = function (text) {
    try {
      if (window.AndroidModem && window.AndroidModem.copyText) { window.AndroidModem.copyText(text); return; }
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text); if (typeof showToast === "function") showToast("הועתק", "הנתונים הועתקו ללוח"); return; }
    } catch (e) {}
    var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (e) {} document.body.removeChild(ta);
  };

  /* enlarge the map: hide the app header and every panel; floating controls stay */
  function toggleFull(force) {
    var on = typeof force === "boolean" ? force : !document.body.classList.contains("rt-fullmap");
    document.body.classList.toggle("rt-fullmap", on);
    var b = $("rt-map-full"); if (b) b.textContent = on ? "⤡" : "⤢ הגדל";
    syncMapBar();
    if (map) setTimeout(function () { map.invalidateSize(); refreshAntennas(); updateCompassLine(); }, 80);
  }

  window.rtMap = {
    toggleFull: toggleFull,
    setCompass: setCompass,
    _compass: function () { return { on: compassOn, az: compassAz, raw: compassRaw, offset: compassOffset, rotate: compassRotate }; },
    setCompassRotate: setCompassRotate,
    setDriveCal: setDriveCal,
    _drive: function () { return { on: drive.on, accepted: drive.accepted, n: drive.n, x: drive.x, sigma: drive.P != null ? Math.sqrt(drive.P) : null }; },
    obsRows: obsRows,
    openStation: function (idx) {
      var d = data(); if (!map || !d) return;
      forceIdx = idx; openIdx = idx;
      map.setView([d.rows[idx][0], d.rows[idx][1]], Math.max(map.getZoom(), 17), { animate: false });
      setAuto(false, true);
      refreshAntennas();
      if (markers[idx]) markers[idx].openPopup();
    },
    onShow: function () {
      build();
      if (map) setTimeout(function () { map.invalidateSize(); recompute(); }, 50);
    },
    setAutoCenter: setAuto,
    recompute: recompute,
    get map() { return map; },
    get assoc() { return assoc; },
    _openIdx: function () { return openIdx; },
    _heading: function () { return heading; },
    _bearing: function () { return curBearing; }
  };
})();
