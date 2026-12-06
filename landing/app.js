/*
 * Xaviour landing — behaviour. No dependencies. ALL data is fictional demo
 * data. The Today deck reproduces the real product's spring physics
 * (TodayDeck.tsx: k=170, damping .92, 1:1 drag, peeks at translate/scale/
 * opacity). Every animation is skipped or instant under reduced motion.
 */
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ── reveal on scroll ── */
const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
}, { threshold: 0.16 });
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

/* ── topbar: dark over the hero, solid over light scenes ── */
const topbar = document.getElementById("topbar");
new IntersectionObserver(([e]) => topbar.classList.toggle("solid", !e.isIntersecting),
  { rootMargin: "-72px 0px 0px 0px" }).observe(document.getElementById("hero"));

/* ── hero headline ── */
(() => {
  const h = document.getElementById("hero-title");
  const words = "Your communication, already handled.".split(" ");
  if (reduced) { h.textContent = words.join(" "); return; }
  words.forEach((w, i) => {
    const s = document.createElement("span");
    s.className = "hero-word";
    s.style.animationDelay = `${200 + i * 120}ms`;
    s.textContent = w;
    h.appendChild(s);
    if (i < words.length - 1) h.appendChild(document.createTextNode(" "));
  });
})();

/* ── hero: dense rain of messages absorbed by the orb; a few crisp outputs emerge ── */
const PILL_LABELS = ["newsletter", "receipt", "shipping update", "promo 40% off", "meeting notes", "invoice",
  "status update", "social", "security code", "booking", "press digest", "renewal notice", "survey",
  "release notes", "payment received", "delivery", "digest", "terms update", "welcome", "statement"];
const OUT_CHIPS = ["Decision · needs you", "Watching · they owe you", "Live · code found", "Draft · ready to review"];
(() => {
  const rain = document.getElementById("flow-rain");
  const out = document.getElementById("flow-out");
  if (reduced) return;
  for (let i = 0; i < 26; i++) {
    const p = document.createElement("span");
    p.className = `flow-pill${i % 3 === 2 ? " deep" : ""}`;
    p.innerHTML = `<i></i>${PILL_LABELS[i % PILL_LABELS.length]}`;
    p.style.setProperty("--y0", `${8 + Math.random() * 330}px`);
    p.style.setProperty("--y1", `${175 + (Math.random() - 0.5) * 26}px`);
    p.style.setProperty("--op", `${0.55 + Math.random() * 0.4}`);
    p.style.setProperty("--dur", `${4.6 + Math.random() * 4.6}s`);
    p.style.setProperty("--delay", `${-Math.random() * 9}s`);
    rain.appendChild(p);
  }
  OUT_CHIPS.forEach((label, i) => {
    const c = document.createElement("span");
    c.className = "out-chip";
    c.innerHTML = `<i></i>${label}`;
    c.style.top = `${64 + i * 66}px`;
    c.style.setProperty("--cd", `${1.2 + i * 1.35}s`);
    out.appendChild(c);
  });
})();
function animateCount(el, to, ms, fmt = (n) => n) {
  if (reduced) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const tick = (t) => {
    const p = Math.min(1, (t - t0) / ms);
    el.textContent = fmt(Math.round(to * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
const heroStatsIO = new IntersectionObserver(([e]) => {
  if (!e.isIntersecting) return;
  heroStatsIO.disconnect();
  animateCount(document.getElementById("fs-arrived"), 286, 1500);
  setTimeout(() => animateCount(document.getElementById("fs-need"), 4, 600), reduced ? 0 : 1000);
  setTimeout(() => animateCount(document.getElementById("fs-time"), 47, 900, (n) => `~${n} min`), reduced ? 0 : 1500);
}, { threshold: 0.4 });
heroStatsIO.observe(document.getElementById("hero-visual"));

/* ── space nav: white pill springs between segments (product SpaceNav) ── */
const spaceNav = document.getElementById("space-nav");
const spacePill = document.getElementById("space-pill");
function movePill(btn) {
  spacePill.style.left = `${btn.offsetLeft}px`;
  spacePill.style.width = `${btn.offsetWidth}px`;
}
spaceNav.querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    spaceNav.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    movePill(b);
    document.querySelectorAll(".space").forEach((s) => { s.hidden = s.id !== `space-${b.dataset.space}`; });
  });
});
requestAnimationFrame(() => movePill(spaceNav.querySelector("button.on")));
addEventListener("resize", () => movePill(spaceNav.querySelector("button.on")));

/* ── TODAY deck — real physics: spring k=170, damping .92, 1:1 drag, peeks ── */
const DECISIONS = [
  {
    initials: "CD", name: "Cedar Dental", sub: "Billing · double charge · Tue 14:02", chip: ["now", "Needs a reply"],
    lead: "Cedar Dental agree the double charge — they need one detail to refund €85.",
    ctx: "You flagged invoice 2213 three days ago. Their billing team agrees, and asks which card ending the refund should go to. One line closes this out.",
    rec: ["Reply with the card ending", "The draft is ready — prepared from this thread, in your voice. Nothing sends until you confirm."],
    pri: "Review draft", sec: "Decide later", focus: true,
  },
  {
    initials: "NW", name: "Nordwind Airlines", sub: "Flight NW 214 · fare notice · Mon 09:41", chip: ["calm", "Looks resolved"],
    lead: "The fare-difference notice resolved itself — you can clear this.",
    ctx: "Nordwind flagged a fare difference on your Madrid change, but “No payment required” arrived 20 minutes later with the corrected itinerary. Nothing newer contradicts it.",
    rec: ["Clear it", "A newer notice from them would bring this straight back — clearing is local and undoable."],
    pri: "Looks good — clear it", sec: "Keep watching", focus: false,
  },
  {
    initials: "PN", name: "Priya Nair", sub: "Studio project · this morning", chip: ["soon", "Wants an answer"],
    lead: "Priya asked: Thursday or Friday for the site walk-through?",
    ctx: "A real question from a real person — the only kind of mail that should interrupt you. Your Thursday is clear; Friday has the 10:00 supplier call.",
    rec: ["Say Thursday", "A two-line reply is prepared in your usual register. Sent only when you approve it."],
    pri: "Review draft", sec: "I'll answer later", focus: false,
  },
];
const deckEl = document.getElementById("deck");
const dotsEl = document.getElementById("deck-dots");
const deckSt = { index: 0, x: 0, v: 0, raf: 0, width: 640, drag: null, suppress: false };
DECISIONS.forEach(() => dotsEl.appendChild(document.createElement("i")));

function buildDeck() {
  deckEl.innerHTML = "";
  DECISIONS.forEach((d, idx) => {
    const w = document.createElement("div");
    w.className = "dcard";
    w.dataset.idx = idx;
    w.innerHTML = `
      <article>
        <div class="dhead">
          <span class="avatar-round">${d.initials}</span>
          <div class="dwho"><b>${d.name}</b><span>${d.sub}</span></div>
          <span class="dchip ${d.chip[0]}"><i></i>${d.chip[1]}</span>
        </div>
        <p class="dlead">${d.lead}</p>
        <p class="dctx">${d.ctx}</p>
        <div class="drec"><i>✦</i><div><b>${d.rec[0]}</b><p>${d.rec[1]}</p></div></div>
        <div class="dact">
          <button class="dbtn pri">${d.pri}</button>
          <button class="dbtn sec">${d.sec}</button>
          <button class="dmore" data-more>More ›</button>
        </div>
      </article>`;
    deckEl.appendChild(w);
  });
  const prev = document.createElement("button"); prev.className = "deck-arrow"; prev.textContent = "←"; prev.ariaLabel = "Previous decision"; prev.id = "deck-prev";
  const next = document.createElement("button"); next.className = "deck-arrow"; next.textContent = "→"; next.ariaLabel = "Next decision"; next.id = "deck-next";
  deckEl.append(prev, next);
  prev.addEventListener("click", () => go(deckSt.index - 1));
  next.addEventListener("click", () => go(deckSt.index + 1));
}
function layoutDeck() {
  const W = deckEl.clientWidth;
  deckSt.width = Math.min(640, W - (W < 700 ? 8 : 120));
  const GAP = deckSt.width + 28;
  document.getElementById("deck-prev").style.left = `calc(50% - ${deckSt.width / 2 + 58}px)`;
  document.getElementById("deck-next").style.left = `calc(50% + ${deckSt.width / 2 + 14}px)`;
  document.getElementById("deck-prev").style.display = deckSt.index > 0 ? "" : "none";
  document.getElementById("deck-next").style.display = deckSt.index < DECISIONS.length - 1 ? "" : "none";
  deckEl.querySelectorAll(".dcard").forEach((w) => {
    const idx = Number(w.dataset.idx);
    const d = idx - deckSt.x, ad = Math.min(Math.abs(d), 2.2);
    if (ad >= 2.2) { w.style.display = "none"; return; }
    w.style.display = "";
    w.style.width = `${deckSt.width}px`;
    w.style.marginLeft = `${-deckSt.width / 2}px`;
    w.style.transform = `translate3d(${d * GAP}px, ${ad * 10}px, 0) scale(${1 - ad * 0.07})`;
    w.style.opacity = Math.max(0, 1 - ad * 0.55);
    w.style.zIndex = 10 - Math.round(ad * 2);
    w.style.transformOrigin = "50% 60%";
    w.classList.toggle("peek", Math.abs(d) > 0.5);
  });
  [...dotsEl.children].forEach((i, k) => i.classList.toggle("on", k === deckSt.index));
}
function springTo() {
  cancelAnimationFrame(deckSt.raf);
  if (reduced) { deckSt.x = deckSt.index; deckSt.v = 0; layoutDeck(); return; }
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(0.032, (now - last) / 1000); last = now;
    const k = 170, c = 2 * Math.sqrt(k) * 0.92;
    const a = -k * (deckSt.x - deckSt.index) - c * deckSt.v;
    deckSt.v += a * dt; deckSt.x += deckSt.v * dt;
    if (Math.abs(deckSt.x - deckSt.index) < 0.0008 && Math.abs(deckSt.v) < 0.008) { deckSt.x = deckSt.index; deckSt.v = 0; layoutDeck(); return; }
    layoutDeck();
    deckSt.raf = requestAnimationFrame(step);
  };
  deckSt.raf = requestAnimationFrame(step);
}
function go(i) { deckSt.index = Math.max(0, Math.min(DECISIONS.length - 1, i)); springTo(); }
buildDeck(); layoutDeck();
addEventListener("resize", layoutDeck);

deckEl.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest("button,a")) return;
  deckSt.drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, start: deckSt.x, t: performance.now(), vx: 0, moved: false };
  cancelAnimationFrame(deckSt.raf);
});
deckEl.addEventListener("pointermove", (e) => {
  const d = deckSt.drag; if (!d || d.id !== e.pointerId) return;
  const dx = e.clientX - d.x0;
  if (!d.moved) {
    if (Math.abs(dx) < 10) return;
    if (Math.abs(e.clientY - d.y0) > Math.abs(dx)) { deckSt.drag = null; return; }
    d.moved = true; deckEl.classList.add("grabbing"); deckEl.setPointerCapture(e.pointerId);
  }
  const GAP = deckSt.width + 28;
  let nx = d.start - dx / GAP; const n = DECISIONS.length - 1;
  if (nx < 0) nx = nx / (1 - nx * 3);
  if (nx > n) nx = n + (nx - n) / (1 + (nx - n) * 3);
  const now = performance.now(); d.vx = (nx - deckSt.x) / Math.max(0.001, (now - d.t) / 1000); d.t = now;
  deckSt.x = nx; layoutDeck();
});
function endDrag() {
  const d = deckSt.drag; if (!d) return;
  deckSt.drag = null; deckEl.classList.remove("grabbing");
  if (!d.moved) return;
  const vx = Math.max(-5, Math.min(5, d.vx)); deckSt.v = vx;
  go(Math.round(deckSt.x + vx * 0.12));
  deckSt.suppress = true; setTimeout(() => (deckSt.suppress = false), 0);
}
deckEl.addEventListener("pointerup", endDrag);
deckEl.addEventListener("pointercancel", endDrag);
deckEl.addEventListener("click", (e) => {
  if (deckSt.suppress) return;
  const w = e.target.closest(".dcard"); if (!w) return;
  const idx = Number(w.dataset.idx);
  if (w.classList.contains("peek")) { go(idx); return; }
  if (e.target.closest("[data-more]")) { openFocus(); return; }
  if (e.target.closest("button,a")) return;
  if (DECISIONS[idx].focus) openFocus(); // clicking the card body opens the Brief, as in the product
});
// One-time movement cue (product: drift toward the next peek, spring back).
if (!reduced) setTimeout(() => { if (!deckSt.drag && deckSt.index === 0) { deckSt.v = 1.5; springTo(); } }, 1900);

/* ── FOCUS modal (Brief · Thread · Draft · Original) ── */
const focusEl = document.getElementById("focus");
const DRAFT_TEXT = ["Hi Cedar Dental,", "", "Thanks for sorting this so quickly. Please refund the €85 to the card ending 4417 — the same one the payment came from.", "", "Could you send a corrected invoice for my records once it's done?", "", "Thanks,", "Alex"];
let draftWritten = false;
function openFocus() {
  focusEl.hidden = false;
  document.body.style.overflow = "hidden";
  setFocusTab("brief");
}
function closeFocus() { focusEl.hidden = true; document.body.style.overflow = ""; }
document.getElementById("focus-back").addEventListener("click", closeFocus);
document.getElementById("focus-x").addEventListener("click", closeFocus);
addEventListener("keydown", (e) => { if (e.key === "Escape" && !focusEl.hidden) closeFocus(); });
function setFocusTab(name) {
  document.querySelectorAll("#focus-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.ftab === name));
  document.querySelectorAll("[data-fpane]").forEach((p) => { p.hidden = p.dataset.fpane !== name; });
  if (name === "draft" && !draftWritten) {
    draftWritten = true;
    const body = document.getElementById("f-draft");
    if (reduced) { body.textContent = DRAFT_TEXT.join("\n"); return; }
    let li = 0;
    const write = () => {
      body.textContent = DRAFT_TEXT.slice(0, li + 1).join("\n");
      li += 1;
      if (li < DRAFT_TEXT.length) setTimeout(write, DRAFT_TEXT[li - 1] === "" ? 110 : 320);
    };
    setTimeout(write, 250);
  }
}
document.querySelectorAll("#focus-tabs button").forEach((b) =>
  b.addEventListener("click", () => setFocusTab(b.dataset.ftab)));

/* ── REVIEW: answering resolves; learning is explicit (copy only, no state) ── */
document.querySelectorAll("[data-rev]").forEach((b) =>
  b.addEventListener("click", () => {
    document.getElementById("rev-foot").textContent =
      `“${b.textContent}” noted for this card only. Xaviour will ask before learning a durable rule for this sender.`;
  }));

/* ── TIDY: undo feedback ── */
document.getElementById("tidy-undo-btn").addEventListener("click", (e) => {
  e.currentTarget.closest(".tidy-undo").innerHTML =
    "<span>Undone — all 37 messages are back in the inbox, label removed. (Demo)</span>";
});

/* ── ASK: two turns — answer assembles, then a contextual follow-up ── */
const ASK_Q1 = "Do you remember the restaurant booking for Madrid?";
const ASK_Q2 = "Did they mention outdoor seating?";
function typeInto(el, text, done, caret) {
  if (reduced) { el.textContent = text; done(); return; }
  let i = 0;
  const step = () => {
    if (caret) el.insertBefore(document.createTextNode(text[i]), caret);
    else el.textContent = text.slice(0, i + 1);
    i += 1;
    if (i < text.length) setTimeout(step, 24 + Math.random() * 32);
    else setTimeout(done, 400);
  };
  step();
}
const askIO = new IntersectionObserver(([e]) => {
  if (!e.isIntersecting) return;
  askIO.disconnect();
  const typed = document.getElementById("ask-typed");
  const caret = document.getElementById("ask-caret");
  const a1 = document.getElementById("ask-answer");
  const q2 = document.getElementById("ask-q2");
  const a2 = document.getElementById("ask-answer2");
  [a1, q2, a2].forEach((x) => x.classList.add("ask-keep"));
  const show = (el) => el.classList.replace("ask-hidden", "ask-shown");
  setTimeout(() => typeInto(typed, ASK_Q1, () => {
    caret.remove();
    show(a1);
    setTimeout(() => {
      show(q2);
      typeInto(document.getElementById("ask-typed2"), ASK_Q2, () => show(a2));
    }, reduced ? 0 : 2400);
  }, caret), reduced ? 0 : 450);
}, { threshold: 0.4 });
askIO.observe(document.getElementById("ask-frame"));

/* ── LIVE NOW: rail switches the glance; the code counts down and expires ── */
const railOtp = document.getElementById("rail-otp");
const railFlight = document.getElementById("rail-flight");
function setGlance(which) {
  railOtp.classList.toggle("on", which === "otp");
  railFlight.classList.toggle("on", which === "flight");
  document.getElementById("glance-otp").hidden = which !== "otp";
  document.getElementById("glance-flight").hidden = which !== "flight";
  document.getElementById("glance-kind").textContent = which === "otp" ? "Security code · Vaultree" : "Flight · today";
  document.getElementById("otp-when").style.display = which === "otp" ? "" : "none";
}
railOtp.addEventListener("click", () => setGlance("otp"));
railFlight.addEventListener("click", () => setGlance("flight"));
document.getElementById("otp-copy").addEventListener("click", (e) => {
  const b = e.currentTarget;
  b.textContent = "Copied ✓"; b.disabled = true;
  setTimeout(() => { b.textContent = "Copy code"; b.disabled = false; }, 1600);
});
const otpIO = new IntersectionObserver(([e]) => {
  if (!e.isIntersecting) return;
  otpIO.disconnect();
  if (reduced) return;
  const bar = document.getElementById("otp-bar");
  const when = document.getElementById("otp-when");
  const LIFE = 12;
  bar.style.transition = `transform ${LIFE}s linear`;
  requestAnimationFrame(() => { bar.style.transform = "scaleX(0)"; });
  let left = 45;
  const tick = setInterval(() => {
    left -= 4;
    if (left <= 0) { clearInterval(tick); when.textContent = "expired"; return; }
    when.textContent = `expires in 0:${String(left).padStart(2, "0")}`;
  }, 1000);
  setTimeout(() => {
    document.getElementById("glance").classList.add("expired");
    document.getElementById("glance-foot").textContent = "Expired — cleared itself. When nothing is live, the rail isn't there at all.";
  }, LIFE * 1000 + 300);
}, { threshold: 0.5 });
otpIO.observe(document.getElementById("live-demo"));

/* ── waitlist: local only (localStorage), email required ── */
const form = document.getElementById("waitlist-form");
const errEl = document.getElementById("wl-error");
form.addEventListener("submit", (e) => {
  e.preventDefault();
  errEl.textContent = "";
  const email = document.getElementById("wl-email").value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { errEl.textContent = "Please enter a valid email address."; return; }
  const entry = {
    email,
    name: document.getElementById("wl-name").value.trim() || null,
    pain: document.getElementById("wl-pain").value.trim() || null,
    at: new Date().toISOString(),
  };
  const list = JSON.parse(localStorage.getItem("xaviour-waitlist") ?? "[]");
  if (!list.some((x) => x.email === email)) list.push(entry);
  localStorage.setItem("xaviour-waitlist", JSON.stringify(list));
  const seat = list.findIndex((x) => x.email === email) + 1;
  form.style.display = "none";
  document.getElementById("joined-title").textContent =
    seat <= 30 ? `You're #${seat} of the founding 30.` : "You're on the list.";
  document.getElementById("joined-sub").textContent = seat <= 30
    ? `3 months free is locked in${entry.name ? `, ${entry.name}` : ""}. We'll be in touch personally when your seat opens.`
    : "The founding 30 are full, but you're next in line — we'll be in touch soon.";
  document.getElementById("wl-joined").classList.add("show");
});
