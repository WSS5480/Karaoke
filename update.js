/* Keeps installed apps up to date on their own: no re-adding or re-saving needed.
   Checks for a new version every time the app opens or comes back to the screen,
   and reloads once when a new version has been installed. */
(function () {
  if (!("serviceWorker" in navigator)) return;
  var m = location.pathname.match(/^\/b\/[a-z0-9-]+\//), base = m ? m[0] : "/";
  var hadController = !!navigator.serviceWorker.controller, reloaded = false;
  navigator.serviceWorker.register(base + "sw.js").then(function (reg) {
    var check = function () { reg.update().catch(function () {}); };
    check();
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") check(); });
    setInterval(check, 30 * 60 * 1000);
  }).catch(function () {});
  navigator.serviceWorker.addEventListener("controllerchange", function () {
    if (!hadController) { hadController = true; return; }      // first install: nothing to refresh
    if (reloaded) return; reloaded = true;
    // don't interrupt someone typing: wait until they're not in a text box
    var go = function () {
      try { if (window.top !== window) return; } catch (e) { return; }
      var a = document.activeElement; try { while (a && a.tagName === "IFRAME" && a.contentDocument) a = a.contentDocument.activeElement; } catch (e) {}
      if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return setTimeout(go, 3000);
      var L = 0, now = Date.now(); try { L = Number(localStorage.getItem("dive_autoreload_at")) || 0; } catch (e) {}
      if (now - L < 300000) return;
      try { localStorage.setItem("dive_autoreload_at", String(now)); } catch (e) {}
      location.reload(); };
    go();
  });
})();

/* New version on the server? Every answer from the server carries its build stamp; when it differs from
   the one this page was built with, the page reloads itself as soon as nobody is typing. So a deploy
   reaches every open phone within a few seconds, installed app or not. */
(function () {
  var meta = document.querySelector('meta[name="dive-build"]'), mine = meta && meta.content;
  if (!mine || !window.fetch) return;
  var pending = false, target = "";
  // inside the Owner / Manager app tabs the page never reloads itself: the app around it reloads once and brings every tab up to date
  var framed = false; try { framed = window.top !== window; } catch (e) { framed = true; }
  function typing() {   // also looks inside the app tabs (a frame's text box shows up here as the IFRAME)
    var a = document.activeElement;
    try { while (a && a.tagName === "IFRAME" && a.contentDocument) a = a.contentDocument.activeElement; } catch (e) {}
    return !!(a && /INPUT|TEXTAREA|SELECT/.test(a.tagName));
  }
  function go() {
    if (framed) return;
    if (typing() || document.querySelector(".tmodal:not([hidden]),.forcepin:not([hidden]),#vidWork:not([hidden]),.sugg:not([hidden])") || document.body.classList.contains("posting")) return setTimeout(go, 3000);   // not while posting, making a video or picking a song
    // loop guard: never reload twice for the SAME new version within 5 minutes (a phone can't get stuck reloading itself),
    // but every newer version still goes through, so quick back-to-back updates reach everyone
    var k = "dive_autoreload", now = Date.now(), rec = "", ok = true;
    function get() { try { return sessionStorage.getItem(k) || ""; } catch (e) { try { return localStorage.getItem(k) || ""; } catch (e2) { return null; } } }
    function put(v) { try { sessionStorage.setItem(k, v); } catch (e) { try { localStorage.setItem(k, v); } catch (e2) {} } }
    rec = get(); if (rec === null) return;
    var p = rec.split("|"), lastTarget = p[0], lastAt = Number(p[1]) || 0;
    if (lastTarget === target && now - lastAt < 300000) return setTimeout(go, 300000 - (now - lastAt) + 2000);
    // and never more than one automatic reload every 5 minutes on this phone, whatever the version (no reload chains)
    var L = 0; try { L = Number(localStorage.getItem("dive_autoreload_at")) || 0; } catch (e) {}
    if (now - L < 300000) return setTimeout(go, 300000 - (now - L) + 2000);
    try { localStorage.setItem("dive_autoreload_at", String(now)); } catch (e) {}
    put(target + "|" + now);
    location.reload();
  }
  function seen(b) { target = b; if (!pending) { pending = true; setTimeout(go, 1500); } }
  if (!framed) window.__diveSawBuild = seen;   // a tab inside the Owner / Manager app tells the app around it
  window.diveNewBuild = function () { return pending; };
  var orig = window.fetch;
  window.fetch = function () {
    return orig.apply(this, arguments).then(function (r) {
      try { var b = r.headers.get("x-dive-build"); if (b && b !== mine) { if (framed) { try { window.top.__diveSawBuild && window.top.__diveSawBuild(b); } catch (e) {} } else seen(b); } } catch (e) {}
      return r;
    });
  };
})();

/* Pull down to refresh, on every page (installed home-screen apps don't have it built in).
   Only starts when the page is scrolled to the very top and the finger isn't inside a scrolling box or a text field. */
(function () {
  if (!("ontouchstart" in window)) return;
  var startY = null, dist = 0, armed = false, TRIGGER = 80;
  var tip = document.createElement("div");
  tip.setAttribute("aria-hidden", "true");
  tip.style.cssText = "position:fixed;left:50%;top:0;z-index:2147483646;transform:translate(-50%,-60px);transition:transform .15s;" +
    "background:#131713;color:#5fd36e;border:1px solid #39b54a;border-radius:999px;padding:8px 14px;font:600 14px system-ui,-apple-system,sans-serif;" +
    "box-shadow:0 6px 20px rgba(0,0,0,.5);pointer-events:none";
  tip.textContent = "↓ Pull to refresh";
  var add = function () { if (document.body && !tip.parentNode) document.body.appendChild(tip); };
  if (document.body) add(); else document.addEventListener("DOMContentLoaded", add);
  function scrolledInside(el) {
    if (el && el.nodeType !== 1) el = el.parentElement;
    for (; el && el.nodeType === 1 && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (/INPUT|TEXTAREA|SELECT/.test(el.tagName)) return true;
      if (el.scrollTop > 0) return true;
      var oy = getComputedStyle(el).overflowY;
      if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight && el.scrollTop > 0) return true;
    }
    return false;
  }
  function openModal() { return !!document.querySelector(".tmodal:not([hidden]),.forcepin:not([hidden]),.iosguide:not([hidden])"); }
  window.addEventListener("touchstart", function (e) {
    startY = null; dist = 0; armed = false;
    if (e.touches.length !== 1 || (window.scrollY || document.documentElement.scrollTop) > 0 || scrolledInside(e.target) || openModal()) return;
    startY = e.touches[0].clientY;
  }, { passive: true });
  window.addEventListener("touchmove", function (e) {
    if (startY === null) return;
    dist = e.touches[0].clientY - startY;
    if (dist <= 0 || (window.scrollY || document.documentElement.scrollTop) > 0) { tip.style.transform = "translate(-50%,-60px)"; armed = false; return; }
    var y = Math.min(dist / 2, 70) - 50;
    armed = dist > TRIGGER;
    tip.textContent = armed ? "↻ Release to refresh" : "↓ Pull to refresh";
    tip.style.transform = "translate(-50%," + (y + 10) + "px)";
  }, { passive: true });
  // iPhones often end a pull with "touchcancel" (the page bounce takes over), so treat both the same.
  // Pages that can reload their data in place (window.diveRefresh) do that: no blank screen, no flash.
  var busy = false;
  function finish() {
    if (startY === null) return;
    startY = null;
    if (armed && !busy) {
      busy = true; tip.textContent = "Refreshing…"; tip.style.transform = "translate(-50%,16px)";
      var done = function () { tip.textContent = "Updated ✓"; setTimeout(function () { tip.style.transform = "translate(-50%,-60px)"; busy = false; }, 700); };
      if (typeof window.diveRefresh === "function" && !(window.diveNewBuild && window.diveNewBuild())) {
        try { Promise.resolve(window.diveRefresh()).then(done, function () { location.reload(); }); } catch (e) { location.reload(); }
      } else setTimeout(function () { location.reload(); }, 150);
    } else if (!busy) tip.style.transform = "translate(-50%,-60px)";
    armed = false;
  }
  window.addEventListener("touchend", finish, { passive: true });
  window.addEventListener("touchcancel", finish, { passive: true });
})();
