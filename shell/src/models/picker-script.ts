// The script of Models › Setup › Model for each task (picker-page.ts).
// Nothing it does on a mere choice sends a request, reloads the page or
// changes its address (the owner, 2026-11-27: "upon changing a model in the
// dropdwon, i believe some request is sent"):
//
// - Each dropdown opens a list of the task's models, with a search box at its
//   top when the list is long; arrows, Enter and Escape work in it. Choosing
//   a model sets the row's plain select (the form's own field) and marks the
//   row changed. Choosing a task's fallback as its main model swaps the two.
//   A fallback list hides the row's main model.
// - The bar under the list counts the changed rows, with Undo and Save. Save
//   sends every changed row in one request, asking for JSON; the answer is the
//   page's <main>, swapped in place with the scroll kept and what it says shown
//   in the bar for a few seconds, or a problem shown in the bar with the
//   choices kept. A problem that says a check could not be made comes with
//   Try again, which sends the same request again in place.
// - Accept all, Use my free models and Ask Admin for help (forms marked
//   data-fetch; Accept all's own fields are the proposals its rows show) are
//   sent in place the same way. A problem that names a model the user's
//   settings on the provider block comes with the link to those settings.
//   The two taps (data-rows) carry the changed rows, which are saved as
//   chosen in the same request, so the answer never drops a choice (a tap
//   leaves those rows as chosen). Help carries none and saves nothing: its
//   answer shows in the banner only, and the rows stay as they are.
// - Try it sends its row's task alone, asking for JSON, and puts the answer
//   under the row, in place: the button reads "Trying…" and is disabled while
//   the call runs, and the rest of the page is left as it is. It waits while
//   its row has changes not saved, since it calls the saved models only.
// - A page drawn from the account's figures last read (main marked
//   data-live, AKS-179) asks for its <main> again once as it opens, which
//   reads them live, and swaps it in with the scroll, focus and any Try it
//   answer kept: at once, or, while the user is changing a row (or a request
//   or Try it is out), once that is over; a Save or tap's own answer, read
//   live too, supersedes it. That one request is the page's only read: no
//   timer.
// Without the script, the plain selects show, each row has its own Save, and
// every form posts and redirects back (Try it posts and gets the page back
// with its result); an open drawn from the figures last read goes straight
// on to its `?live=1` address, which reads them live before it renders.

export const PICKER_SCRIPT = String.raw`
(function () {
  "use strict";
  var main = document.getElementById("screen");
  if (!main || typeof fetch !== "function" || typeof FormData !== "function") return;
  var busy = false;

  function each(list, fn) { Array.prototype.forEach.call(list, fn); }
  function $(id) { return document.getElementById(id); }
  function pickOf(el) { return el && el.closest ? el.closest("[data-pick]") : null; }
  function selectOf(pick) { return $(pick.getAttribute("data-pick")); }
  function rowOf(el) { return el.closest(".task"); }
  function options(pick) { return pick.querySelectorAll('li[role="option"]'); }
  function visible(pick) { return Array.prototype.filter.call(options(pick), function (o) { return !o.hidden; }); }
  function other(pick) {
    var row = rowOf(pick), role = pick.getAttribute("data-role") === "main" ? "fallback" : "main";
    return row.querySelector('[data-pick][data-role="' + role + '"]');
  }

  // ---------- showing a choice ----------
  function show(pick, value) {
    var sel = selectOf(pick), btn = pick.querySelector(".pick-btn"), pv = btn.querySelector(".pv");
    if (!pv.hasAttribute("data-orig-html")) pv.setAttribute("data-orig-html", pv.innerHTML);
    sel.value = value;
    var match = null;
    each(options(pick), function (o) { var on = o.getAttribute("data-value") === value; o.setAttribute("aria-selected", String(on)); if (on) match = o; });
    var orig = sel.getAttribute("data-orig") || "";
    if (value === orig) pv.innerHTML = pv.getAttribute("data-orig-html");
    else if (match) pv.innerHTML = match.querySelector(".ov").outerHTML;
    if (value === orig) btn.removeAttribute("data-changed"); else btn.setAttribute("data-changed", "");
  }
  // A fallback list never offers the row's main model.
  function hideMain(row) {
    var m = row.querySelector('[data-pick][data-role="main"]'), f = row.querySelector('[data-pick][data-role="fallback"]');
    if (!m || !f) return;
    var mv = selectOf(m).value;
    each(options(f), function (o) { o.hidden = !!mv && o.getAttribute("data-value") === mv; });
  }
  function choose(pick, value) {
    var role = pick.getAttribute("data-role"), mate = other(pick), was = selectOf(pick).value;
    if (role === "main" && mate && selectOf(mate).value === value && value) {
      // The fallback becomes the main model; the old main its fallback, where its list has it.
      var back = Array.prototype.some.call(options(mate), function (o) { return o.getAttribute("data-value") === was; }) ? was : "";
      show(mate, back);
    }
    show(pick, value);
    var row = rowOf(pick);
    hideMain(row);
    mark(row);
  }

  // ---------- changed rows, the bar ----------
  function changed(row) {
    return Array.prototype.some.call(row.querySelectorAll("select.nsel"), function (s) { return s.value !== (s.getAttribute("data-orig") || ""); });
  }
  function mark(row) {
    if (changed(row)) row.setAttribute("data-dirty", ""); else row.removeAttribute("data-dirty");
    // A note about a model the user has just changed no longer applies.
    each(row.querySelectorAll(".t-note [data-about]"), function (n) {
      var s = row.querySelector('[data-pick][data-role="' + n.getAttribute("data-about") + '"]');
      n.hidden = !!s && selectOf(s).value !== (selectOf(s).getAttribute("data-orig") || "");
    });
    // Try it calls the saved models only: it waits for the row's changes to be saved.
    var tb = row.querySelector("[data-try]");
    if (tb && !tb.hasAttribute("aria-busy")) {
      tb.disabled = changed(row);
      if (tb.disabled) tb.title = "Save first: Try it uses the saved models"; else tb.removeAttribute("title");
    }
    var note = row.querySelector(".t-note");
    if (note) note.toggleAttribute("data-quiet", !Array.prototype.some.call(note.querySelectorAll("[data-about], .t-says span:not([data-about]), .t-act:not([data-about])"), function (c) { return !c.hidden; }));
    bar();
  }
  function dirtyRows() { return main.querySelectorAll(".task[data-dirty]"); }
  // A problem's words, then the page that fixes it (the provider's settings),
  // opening in a new tab, or Try again, which sends the refused request again.
  function put(el, problem, link, again) {
    el.textContent = problem || "";
    if (!problem) return;
    if (link && /^https:/.test(link.href)) {
      var a = document.createElement("a");
      a.className = "ext";
      a.href = link.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = link.label;
      el.appendChild(document.createTextNode(" "));
      el.appendChild(a);
    }
    if (again) {
      var t = document.createElement("button");
      t.type = "button";
      t.className = "btn small";
      t.textContent = "Try again";
      t.addEventListener("click", again);
      el.appendChild(document.createTextNode(" "));
      el.appendChild(t);
    }
  }
  function bar(problem, link, again) {
    var b = $("savebar");
    if (!b) return;
    var n = dirtyRows().length;
    b.removeAttribute("data-done");
    b.hidden = n === 0;
    b.querySelector(".sb-n").textContent = n === 1 ? "1 task changed" : n + " tasks changed";
    put(b.querySelector(".sb-err"), problem, link, again);
    // One solid blue button: Save while a row is changed.
    each(main.querySelectorAll(".btn.primary:not([data-save]), .btn[data-was-primary]"), function (x) {
      if (n) { x.classList.remove("primary"); x.setAttribute("data-was-primary", ""); }
      else { x.classList.add("primary"); x.removeAttribute("data-was-primary"); }
    });
  }
  function undo() {
    each(dirtyRows(), function (row) {
      each(row.querySelectorAll("[data-pick]"), function (p) { show(p, selectOf(p).getAttribute("data-orig") || ""); });
      hideMain(row);
      mark(row);
    });
    bar();
  }

  // ---------- the open list ----------
  var open = null, at = -1;
  function setActive(i) {
    var vis = visible(open);
    each(options(open), function (o) { o.classList.remove("on"); });
    at = vis.length ? Math.max(0, Math.min(i, vis.length - 1)) : -1;
    var q = open.querySelector(".pick-q"), list = open.querySelector('[role="listbox"]');
    var target = q || list;
    if (at >= 0) {
      vis[at].classList.add("on");
      target.setAttribute("aria-activedescendant", vis[at].id);
      var box = list, o = vis[at];
      if (o.offsetTop < box.scrollTop) box.scrollTop = o.offsetTop;
      else if (o.offsetTop + o.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = o.offsetTop + o.offsetHeight - box.clientHeight;
    } else target.removeAttribute("aria-activedescendant");
  }
  function filter(pick, text) {
    var t = text.toLowerCase().split(/\s+/).filter(Boolean), shown = 0, mv = "";
    if (pick.getAttribute("data-role") === "fallback") { var m = other(pick); mv = m ? selectOf(m).value : ""; }
    each(options(pick), function (o) {
      var hay = o.getAttribute("data-hay") || "", on = !(mv && o.getAttribute("data-value") === mv);
      for (var i = 0; on && i < t.length; i++) if (hay.indexOf(t[i]) === -1) on = false;
      o.hidden = !on;
      if (on) shown++;
    });
    each(pick.querySelectorAll(".pick-group"), function (g) { g.hidden = !!t.length; });
    pick.querySelector(".pick-none").hidden = shown > 0;
    setActive(0);
  }
  function openPick(pick) {
    if (open && open !== pick) closePick(false);
    var pop = pick.querySelector(".pick-pop"), btn = pick.querySelector(".pick-btn");
    if (!pop || btn.disabled) return;
    open = pick;
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    var q = pick.querySelector(".pick-q");
    if (q) q.value = "";
    filter(pick, "");
    var vis = visible(pick), sel = 0;
    vis.forEach(function (o, i) { if (o.getAttribute("aria-selected") === "true") sel = i; });
    setActive(sel);
    (q || pick.querySelector('[role="listbox"]')).focus();
  }
  function closePick(focusBtn) {
    if (!open) return;
    var pick = open;
    open = null;
    pick.querySelector(".pick-pop").hidden = true;
    var btn = pick.querySelector(".pick-btn");
    btn.setAttribute("aria-expanded", "false");
    if (focusBtn) btn.focus();
  }

  // ---------- the open's live read ----------
  // Drawn from the account's figures last read (main marked data-live), the
  // page asks for its <main> again once, which reads them live, and puts the
  // answer in place: at once, or, while a row is changed, a list is open, a
  // request is out or Try it runs, once that is over (settle). A Save or tap
  // answers with its own live read, which supersedes it.
  var held = null;
  function quietNow() { return busy || open || dirtyRows().length || main.querySelector("[data-try][aria-busy]"); }
  function place(html) {
    held = null;
    var y = window.scrollY || 0, a = document.activeElement, id = a && a.id, tried = {};
    // A Try it's answer already under its row stays there.
    each(main.querySelectorAll(".try-out"), function (o) { if (o.innerHTML) tried[o.id] = o.innerHTML; });
    main.innerHTML = html;
    Object.keys(tried).forEach(function (k) { var o = $(k); if (o && !o.innerHTML) o.innerHTML = tried[k]; });
    if (window.scrollTo) window.scrollTo(0, y);
    each(main.querySelectorAll(".task"), hideMain);
    var back = id && $(id);
    if (back && back.focus) back.focus({ preventScroll: true });
  }
  function settle() { if (held !== null && !quietNow()) place(held); }
  function readLive() {
    main.removeAttribute("data-live");
    fetch(location.pathname + location.search, { headers: { accept: "application/json" }, credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (j) {
        if (typeof j.main !== "string") throw new Error("no main");
        if (!quietNow()) { place(j.main); return; }
        held = j.main;
        var note = main.querySelector("[data-live-note]");
        if (note) note.remove();
      })
      .catch(function () {
        var note = main.querySelector("[data-live-note]");
        if (note) note.innerHTML = "<p>Couldn't check your account just now. The lists show what it allowed when last checked; Save checks again.</p>";
      });
  }

  // ---------- sending in place ----------
  // The answer's <main> in place, the scroll kept; what it says shows in
  // the bar at the foot of the screen for a few seconds, and in the banner.
  function swap(html) {
    var y = window.scrollY || 0;
    held = null;
    main.innerHTML = html;
    if (window.scrollTo) window.scrollTo(0, y);
    var b = main.querySelector('[data-part="banner"] [tabindex]'), bar = $("savebar");
    if (b) b.focus({ preventScroll: true });
    if (b && bar) {
      bar.hidden = false;
      bar.setAttribute("data-done", "");
      bar.querySelector(".sb-n").textContent = b.textContent;
      setTimeout(function () { if (bar.hasAttribute("data-done")) bar.hidden = true; }, 4000);
    }
  }
  function say(text, cls, role, link, again) {
    var banner = main.querySelector('[data-part="banner"]');
    if (!banner) return;
    banner.innerHTML = '<div class="banner ' + cls + '" role="' + role + '" tabindex="-1"></div>';
    put(banner.firstChild, text, link, again);
    banner.firstChild.focus({ preventScroll: true });
  }
  function send(action, body, answered) {
    if (busy) return false;
    busy = true;
    main.setAttribute("aria-busy", "true");
    fetch(action, { method: "POST", body: body, headers: { accept: "application/json" }, credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.main) swap(j.main);
        else if (j.said) { say(j.said, "ok", "status"); answered(); }
        else answered(j.problem || "Couldn't save. Try again.", j.link, j.retry === true);
      })
      .catch(function () { answered("Couldn't reach the app. Try again."); })
      .then(function () { busy = false; main.removeAttribute("aria-busy"); settle(); });
    return true;
  }
  // The changed rows, in /change's fields.
  function changedRows() {
    var body = new FormData();
    each(dirtyRows(), function (row) {
      body.append("task", row.getAttribute("data-task"));
      each(row.querySelectorAll("select.nsel"), function (s) { body.append(s.name, s.value); });
    });
    return body;
  }
  function save() {
    if (!dirtyRows().length) return;
    var body = changedRows();
    var btn = main.querySelector("[data-save]");
    var sent = send(main.querySelector(".task-f").getAttribute("action"), body, function (problem, link, retry) {
      if (btn) { btn.disabled = false; btn.textContent = "Save"; }
      bar(problem, link, retry ? save : undefined);
    });
    if (sent && btn) { btn.disabled = true; btn.textContent = "Saving…"; }
  }

  // ---------- Try it ----------
  // The answer goes under its row, found again by its task once it comes
  // back, in case the page's <main> was swapped meanwhile.
  function tryIt(btn) {
    if (btn.disabled || btn.hasAttribute("aria-busy")) return;
    var id = rowOf(btn).getAttribute("data-task");
    var body = new FormData();
    body.append("task", id);
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.innerHTML = '<span class="spin" aria-hidden="true"></span>Trying…';
    var out = $("try-" + id);
    if (out) out.innerHTML = '<p class="tr-wait">Sending the sample prompt…</p>';
    function put(html) { var o = $("try-" + id); if (o) o.innerHTML = html; }
    fetch(btn.getAttribute("formaction"), { method: "POST", body: body, headers: { accept: "application/json" }, credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (j) { put(j.tried || '<p class="tr-wait">No answer came back. Try again.</p>'); })
      .catch(function () { put('<p class="tr-wait">Couldn\'t reach the app. Try again.</p>'); })
      .then(function () {
        var b = $("try-btn-" + id);
        if (!b) return;
        b.removeAttribute("aria-busy");
        b.textContent = "Try it";
        b.disabled = false;
        var row = rowOf(b);
        if (row) mark(row);
        settle();
      });
  }

  // ---------- events ----------
  document.addEventListener("click", function (e) {
    var t = e.target;
    var tb = t.closest("[data-try]");
    if (tb && main.contains(tb)) { e.preventDefault(); tryIt(tb); return; }
    var btn = t.closest(".pick-btn");
    if (btn && main.contains(btn)) { var p = pickOf(btn); if (open === p) closePick(true); else openPick(p); return; }
    var o = t.closest('li[role="option"]');
    if (o && open && open.contains(o)) { var pk = open; closePick(true); choose(pk, o.getAttribute("data-value")); return; }
    if (open && !open.contains(t)) closePick(false);
    var go = t.closest("[data-open]");
    if (go) { e.preventDefault(); var target = main.querySelector('[data-pick="' + go.getAttribute("data-open") + '"]'); if (target) { target.scrollIntoView({ block: "center" }); openPick(target); } return; }
    if (t.closest("[data-save]")) { save(); return; }
    if (t.closest("[data-undo]")) { undo(); var first = main.querySelector(".pick-btn"); if (first) first.focus(); }
  });
  document.addEventListener("input", function (e) {
    if (open && e.target.classList && e.target.classList.contains("pick-q")) filter(open, e.target.value);
  });
  document.addEventListener("keydown", function (e) {
    var t = e.target;
    if (!open) {
      var b = t.closest && t.closest(".pick-btn");
      if (b && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); openPick(pickOf(b)); }
      return;
    }
    if (!open.contains(t)) return;
    var vis = visible(open);
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(at + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(at - 1); }
    else if (e.key === "Home" && !open.querySelector(".pick-q")) { e.preventDefault(); setActive(0); }
    else if (e.key === "End" && !open.querySelector(".pick-q")) { e.preventDefault(); setActive(vis.length - 1); }
    else if (e.key === "Enter") { e.preventDefault(); if (at >= 0 && vis[at]) { var pk = open; closePick(true); choose(pk, vis[at].getAttribute("data-value")); } }
    else if (e.key === "Escape") { e.preventDefault(); closePick(true); }
    else if (e.key === "Tab") closePick(false);
  });
  function submitForm(f) {
    var b = f.querySelector('button[type="submit"]');
    var rows = f.hasAttribute("data-rows");
    var body = rows ? changedRows() : new FormData();
    // The form's own fields: Accept all's proposals, as their rows show them.
    each(f.querySelectorAll('input[type="hidden"]'), function (h) { body.append(h.name, h.value); });
    var sent = send(f.getAttribute("action"), body, function (problem, link, retry) {
      if (b) b.disabled = false;
      if (!problem) return;
      var again = retry ? function () { submitForm(f); } : undefined;
      // A refused change shows in the bar, beside the rows it is about.
      if (rows && dirtyRows().length) bar(problem, link, again);
      else say(problem, "warn", "alert", link, again);
    });
    if (sent && b) b.disabled = true;
  }
  document.addEventListener("submit", function (e) {
    var f = e.target;
    if (!main.contains(f) || !f.hasAttribute("data-fetch")) return;
    e.preventDefault();
    submitForm(f);
  });
  window.addEventListener("beforeunload", function (e) { if (dirtyRows().length) { e.preventDefault(); e.returnValue = ""; } });
  // After the handlers above: a live answer held back goes in once the
  // click or key that ended the change (Undo, a list closed, a row chosen
  // back) is done.
  document.addEventListener("click", settle);
  document.addEventListener("keydown", settle);

  each(main.querySelectorAll(".task"), hideMain);
  if (main.getAttribute("data-live") !== null) readLive();
})();
`;
