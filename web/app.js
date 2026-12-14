// Jarvis HUD: voice (wake word + spoken replies), webcam hand gestures, floating panels.
const $ = (s) => document.querySelector(s);
const stage = $("#stage"), video = $("#cam"), canvas = $("#hands"), ctx = canvas.getContext("2d");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ------------------------------------------------------------------ state
let micOn = false, speaking = false, busy = false, awakeUntil = 0, started = false;
const LABELS = { off: "STANDBY", muted: "MIC OFF", idle: "ONLINE", listening: "LISTENING", thinking: "WORKING", speaking: "SPEAKING" };
function refreshState() {
  const s = !started ? "off" : speaking ? "speaking" : busy ? "thinking"
    : !micOn ? "muted" : Date.now() < awakeUntil ? "listening" : "idle";
  if (document.body.dataset.state !== s) {
    document.body.dataset.state = s;
    $("#core-label").textContent = LABELS[s];
  }
}
setInterval(refreshState, 250);
const chip = (id, cls, text) => { const el = $(id); el.className = "chip " + cls; if (text) el.textContent = text; };

// ------------------------------------------------------------------ panels
const panels = new Map(); // type -> {type, el, x, y, s, stop}
let zTop = 10;
const TITLES = { clock: "CLOCK", system: "SYSTEM", weather: "WEATHER", timer: "TIMER", notes: "NOTES", help: "COMMANDS" };
const LAYOUT = { // width, and where it first appears (fractions of the window)
  clock: [340, .06, .15], system: [360, .48, .15], weather: [340, .06, .52],
  timer: [300, .52, .56], notes: [380, .29, .52], help: [560, .20, .13],
};

function place(p) {
  p.el.style.transform = `translate(${p.x}px, ${p.y}px) scale(${p.s})`;
}
function openPanel(type, data) {
  if (!TITLES[type]) return;
  let p = panels.get(type);
  if (!p) {
    const [w, fx, fy] = LAYOUT[type];
    const el = document.createElement("div");
    el.className = "panel";
    el.dataset.type = type;
    el.style.width = w + "px";
    el.innerHTML = `<div class="p-head"><span>${TITLES[type]}</span><button data-tap data-close="${type}">✕</button></div><div class="p-body"></div>`;
    stage.appendChild(el);
    p = { type, el, s: 1, stop: null, // keep it fully on screen on small windows
      x: Math.max(10, Math.min(Math.round(innerWidth * fx), innerWidth - w - 20)), y: Math.round(innerHeight * fy) };
    panels.set(type, p);
    document.body.classList.add("has-panels");
  } else if (p.stop) { p.stop(); p.stop = null; }
  p.el.style.zIndex = ++zTop;
  p.stop = RENDER[type](p.el.querySelector(".p-body"), data) || null;
  place(p);
}
function closePanel(type) {
  const p = panels.get(type);
  if (!p) return;
  if (p.stop) p.stop();
  panels.delete(type);
  for (const [id, g] of grabs) if (g.p === p) grabs.delete(id);
  p.el.classList.add("closing");
  setTimeout(() => p.el.remove(), 200);
  if (!panels.size) document.body.classList.remove("has-panels");
}
const closeAll = () => [...panels.keys()].forEach(closePanel);

const bar = (id, label) => `<div class="bar" data-bar="${id}"><div class="row"><span>${label}</span><span class="v">--</span></div><div class="track"><div class="fill"></div></div></div>`;
function setBar(body, id, pct, text) {
  const b = body.querySelector(`[data-bar="${id}"]`);
  if (!b) return;
  if (pct == null) { b.style.display = "none"; return; }
  b.querySelector(".v").textContent = text;
  const f = b.querySelector(".fill");
  f.style.width = Math.min(100, pct) + "%";
  f.classList.toggle("hi", pct >= 85);
}
const every = (ms, fn) => { fn(); const t = setInterval(fn, ms); return () => clearInterval(t); };

const RENDER = {
  clock(body) {
    body.innerHTML = `<div class="big"></div><div class="sub"></div>`;
    return every(500, () => {
      const d = new Date();
      const [t, ap] = d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).split(" ");
      body.firstChild.innerHTML = `${t}<small>${ap || ""}</small>`;
      body.lastChild.textContent = d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    });
  },
  system(body) {
    body.innerHTML = bar("cpu", "PROCESSOR") + bar("ram", "MEMORY") + bar("disk", "DISK C:") + bar("bat", "BATTERY");
    return every(2000, async () => {
      try {
        const s = await (await fetch("/api/stats")).json();
        setBar(body, "cpu", s.cpu ?? 0, s.cpu == null ? "..." : Math.round(s.cpu) + "%");
        setBar(body, "ram", s.ram, `${s.ram_used_gb} / ${s.ram_total_gb} GB`);
        setBar(body, "disk", s.disk, `${s.disk_free_gb} GB FREE`);
        setBar(body, "bat", s.battery, s.battery + "%" + (s.charging ? " ⚡" : ""));
        const f = body.querySelector('[data-bar="bat"] .fill');
        if (f && s.battery != null) f.classList.toggle("hi", s.battery <= 20);
      } catch { /* server gone - keep the last figures */ }
    });
  },
  weather(body, w) {
    w = w || JSON.parse(localStorage.getItem("jarvis.weather") || "null");
    if (!w) { body.innerHTML = `<div class="muted">Say <b>“Jarvis, weather in Delhi”</b>.<br>Or <b>“Jarvis, set my city to Delhi”</b> and then just ask for the weather.</div>`; return; }
    localStorage.setItem("jarvis.weather", JSON.stringify(w));
    body.innerHTML = `<div class="big">${esc(w.temp)}<small>°C</small></div><div class="sub">${esc(w.city)} · ${esc(w.desc)}</div>
      <div class="wx"><div>FEELS<b>${esc(w.feels)}°</b></div><div>HIGH / LOW<b>${esc(w.high)}° / ${esc(w.low)}°</b></div><div>HUMIDITY<b>${esc(w.humidity)}%</b></div><div>WIND<b>${esc(w.wind)} km/h</b></div></div>`;
  },
  timer(body) {
    body.innerHTML = `<div class="big"></div><div class="sub"></div>`;
    return every(250, () => {
      if (!timer) { body.firstChild.textContent = "00:00"; body.lastChild.textContent = "Say “timer for 5 minutes”"; return; }
      const left = Math.max(0, Math.ceil((timer.end - Date.now()) / 1000));
      const h = Math.floor(left / 3600), m = Math.floor(left % 3600 / 60), s = left % 60;
      body.firstChild.textContent = (h ? h + ":" : "") + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
      body.lastChild.textContent = left ? "Counting down" : "Finished";
    });
  },
  notes(body) {
    const notes = getNotes();
    body.innerHTML = notes.length
      ? `<ul class="notes">${notes.map((n, i) => `<li><span>${esc(n)}</span><button data-tap data-del="${i}">✕</button></li>`).join("")}</ul>`
      : `<div class="muted">No notes yet. Say <b>“Jarvis, note that the meeting is at five”</b>.</div>`;
  },
  help(body) {
    const rows = [
      ["VOICE - SAY “JARVIS”, THEN"],
      ["what time is it", "clock and date"], ["weather in Mumbai", "live weather"],
      ["timer for 20 minutes", "countdown"], ["note that …", "saves a note"],
      ["system status", "CPU, memory, battery"], ["open notepad / chrome / excel", "starts an app"],
      ["open YouTube / Gmail / WhatsApp", "opens the site"], ["search for …", "Google search"],
      ["play … on YouTube", "YouTube search"], ["volume up / down / mute", "PC volume"],
      ["what is 18 percent of 2400", "sums"], ["close everything", "clears the screen"],
      ["CLAPS"], ["Clap once", "wakes Jarvis, then just speak"], ["Clap twice quickly", "puts Jarvis to sleep"],
      ["HANDS - IN FRONT OF THE CAMERA"],
      ["Pinch on a panel and move", "drags it"], ["Scroll the mouse wheel on a panel", "resizes it"],
      ["Pinch on a button", "presses it"], ["Drag a panel off the screen", "closes it"],
    ];
    body.innerHTML = `<div class="help">${rows.map((r) => r.length === 1 ? `<h4>${r[0]}</h4>` : `<span>${r[0]}</span><i>${r[1]}</i>`).join("")}</div>`;
  },
};

// ------------------------------------------------------------------ notes + timer
const getNotes = () => JSON.parse(localStorage.getItem("jarvis.notes") || "[]");
const setNotes = (n) => { localStorage.setItem("jarvis.notes", JSON.stringify(n)); if (panels.has("notes")) openPanel("notes"); };
let timer = null; // {end}
setInterval(() => {
  if (timer && !timer.done && Date.now() >= timer.end) {
    timer.done = true;
    beep();
    openPanel("timer");
    say("Sir, your timer is finished.");
    setTimeout(() => { if (timer && timer.done) timer = null; }, 15000);
  }
}, 300);
let audio;
function beep() {
  try {
    audio = audio || new AudioContext();
    [0, .25, .5].forEach((t) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(.15, audio.currentTime + t);
      g.gain.exponentialRampToValueAtTime(.001, audio.currentTime + t + .18);
      o.start(audio.currentTime + t); o.stop(audio.currentTime + t + .2);
    });
  } catch { /* no audio device */ }
}

// ------------------------------------------------------------------ grabbing (mouse and hands share this)
const grabs = new Map(); // pointer id -> {p, x, y, ox, oy}
const zooms = new Map(); // panel -> {a, b, d0, s0, mx, my, x0, y0}
const partner = (id, p) => [...grabs].find(([k, g]) => g.p === p && k !== id)?.[0];

// What a hand is aiming at: the thing under it, or else the nearest button/panel within reach.
function targetAt(x, y) {
  const el = document.elementFromPoint(x, y);
  if (el?.closest("[data-tap], .panel")) return el;
  let best = null, bestD = 80;
  for (const c of document.querySelectorAll("[data-tap], .panel")) {
    const r = c.getBoundingClientRect();
    const d = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
    if (d < bestD) { bestD = d; best = c; }
  }
  return best || el;
}
function pDown(id, x, y, isHand) {
  const el = isHand ? targetAt(x, y) : document.elementFromPoint(x, y);
  if (isHand) probe.hit = el ? (el.closest("[data-tap]") ? "button" : el.closest(".panel") ? "panel" : el.id || el.tagName) : "nothing";
  if (!el) return;
  const tap = el.closest("[data-tap]");
  if (tap) {
    if (isHand) { tap.classList.add("flash"); setTimeout(() => tap.classList.remove("flash"), 220); tap.click(); }
    return;
  }
  const pe = el.closest(".panel");
  const p = pe && panels.get(pe.dataset.type);
  if (!p) return;
  p.el.style.zIndex = ++zTop;
  p.el.classList.add("grabbed");
  p.el.classList.toggle("by-hand", isHand);
  grabs.set(id, { p, x, y, ox: x - p.x, oy: y - p.y });
  const other = partner(id, p);
  if (other) {
    const o = grabs.get(other);
    zooms.set(p, { a: other, b: id, d0: Math.max(40, Math.hypot(x - o.x, y - o.y)), s0: p.s,
      mx: (x + o.x) / 2, my: (y + o.y) / 2, x0: p.x, y0: p.y });
  }
}
function pMove(id, x, y) {
  const g = grabs.get(id);
  if (!g) return;
  g.x = x; g.y = y;
  const p = g.p, z = zooms.get(p);
  if (z) {
    const a = grabs.get(z.a), b = grabs.get(z.b);
    const k = Math.hypot(a.x - b.x, a.y - b.y) / z.d0;
    p.s = Math.min(2.6, Math.max(.5, z.s0 * k));
    const r = p.s / z.s0, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    p.x = mx - (z.mx - z.x0) * r;
    p.y = my - (z.my - z.y0) * r;
  } else { p.x = x - g.ox; p.y = y - g.oy; }
  place(p);
}
function pUp(id) {
  const g = grabs.get(id);
  if (!g) return;
  grabs.delete(id);
  const p = g.p;
  if (zooms.delete(p)) { // one hand let go: the other carries on dragging from where it is
    const other = partner(id, p);
    if (other) { const o = grabs.get(other); o.ox = o.x - p.x; o.oy = o.y - p.y; }
    return;
  }
  p.el.classList.remove("grabbed", "by-hand");
  const r = p.el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  if (cx < 0 || cx > innerWidth || cy < 0 || cy > innerHeight) closePanel(p.type);
}

stage.addEventListener("pointerdown", (e) => { if (e.button === 0 && !e.target.closest("button,input")) pDown("mouse", e.clientX, e.clientY, false); });
addEventListener("pointermove", (e) => pMove("mouse", e.clientX, e.clientY));
addEventListener("pointerup", () => pUp("mouse"));
stage.addEventListener("wheel", (e) => {
  const p = panels.get(e.target.closest(".panel")?.dataset.type);
  if (!p) return;
  const s = Math.min(2.6, Math.max(.5, p.s * (e.deltaY < 0 ? 1.08 : .93)));
  p.x = e.clientX - (e.clientX - p.x) * s / p.s; p.y = e.clientY - (e.clientY - p.y) * s / p.s; p.s = s;
  place(p);
}, { passive: true });

// ------------------------------------------------------------------ buttons
document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.open) panels.has(b.dataset.open) ? closePanel(b.dataset.open) : openPanel(b.dataset.open);
  else if (b.dataset.close) closePanel(b.dataset.close);
  else if (b.dataset.del) { const n = getNotes(); n.splice(+b.dataset.del, 1); setNotes(n); }
  else if (b.id === "btn-clear") closeAll();
  else if (b.id === "btn-mic") setMic(!micOn);
  else if (b.id === "btn-full") document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
});
$("#typebar").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = $("#typed").value.trim();
  $("#typed").value = "";
  if (t) run(t.replace(/^jarvis[\s,]*/i, ""));
});

// ------------------------------------------------------------------ talking
let voice = null, capTimer;
function pickVoice() {
  const vs = speechSynthesis.getVoices();
  const want = [/Google UK English Male/i, /Microsoft (Ryan|George|Thomas)/i, /en-GB/i, /Microsoft (Ravi|Prabhat|David|Mark|Guy)/i, /en-IN/i, /^en/i];
  for (const w of want) { const v = vs.find((v) => w.test(v.name) || w.test(v.lang)); if (v) { voice = v; return; } }
}
if ("speechSynthesis" in window) { pickVoice(); speechSynthesis.addEventListener("voiceschanged", pickVoice); }

function caption(you, jarvis) {
  if (you != null) $("#cap-you").textContent = you;
  if (jarvis != null) $("#cap-jarvis").textContent = jarvis;
  clearTimeout(capTimer);
  capTimer = setTimeout(() => { $("#cap-you").textContent = ""; $("#cap-jarvis").textContent = ""; }, 9000);
}
function say(text) {
  caption(null, text);
  if (!("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  if (voice) u.voice = voice;
  u.rate = 1.05; u.pitch = .9;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true; speaking = false;
    awakeUntil = Date.now() + 7000; // stay awake for a follow-up without the wake word
    startRec(); refreshState();
  };
  u.onend = u.onerror = done;
  setTimeout(done, 2500 + text.length * 95); // in case the browser never reports the end
  speaking = true;
  try { rec?.abort(); } catch { /* not running */ } // so Jarvis does not hear himself
  refreshState();
  speechSynthesis.speak(u);
}

// ------------------------------------------------------------------ commands
async function run(text) {
  caption("“" + text + "”", "");
  busy = true; refreshState();
  let out;
  try {
    const r = await fetch("/api/command", { method: "POST", headers: { "Content-Type": "application/json", "X-Jarvis": "1" }, body: JSON.stringify({ text }) });
    out = await r.json();
  } catch { out = { say: "I have lost contact with the server, sir.", ui: [] }; }
  busy = false;
  for (const a of out.ui || []) applyUi(a);
  if (out.say) say(out.say);
  refreshState();
}
function applyUi(a) {
  if (a.op === "open") openPanel(a.panel, a.data);
  else if (a.op === "close") closePanel(a.panel);
  else if (a.op === "close_all") closeAll();
  else if (a.op === "timer") { timer = { end: Date.now() + a.seconds * 1000 }; openPanel("timer"); }
  else if (a.op === "timer_cancel") { timer = null; }
  else if (a.op === "note") { setNotes([...getNotes(), a.text]); openPanel("notes"); }
  else if (a.op === "notes_clear") setNotes([]);
  else if (a.op === "mic") setMic(a.on);
}

// ------------------------------------------------------------------ listening
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const WAKE = /\b(jarvis(?:'s)?|jarvish|javis|jervis|jarves|jarwis|garvis|charvis|travis)\b[\s,.!?]*/i;
let rec = null;
function startRec() {
  if (!rec || !micOn || speaking) return;
  try { rec.start(); } catch { /* already running */ }
}
function setupRec() {
  if (!SR) { chip("#st-mic", "err", "NO VOICE IN THIS BROWSER"); return; }
  rec = new SR();
  rec.continuous = true; rec.interimResults = true; rec.lang = "en-IN";
  rec.onstart = () => chip("#st-mic", "on", "MIC");
  rec.onresult = (e) => {
    if (speaking) return;
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript.trim();
      const awake = Date.now() < awakeUntil;
      if (!e.results[i].isFinal) {
        if (awake || WAKE.test(t)) { caption(t, ""); if (awake) awakeUntil = Date.now() + 5000; }
        continue;
      }
      heard(t);
    }
  };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") { micOn = false; chip("#st-mic", "err", "MIC BLOCKED"); syncMicBtn(); }
    else if (e.error === "network") chip("#st-mic", "err", "MIC NEEDS INTERNET");
  };
  rec.onend = () => { if (micOn) setTimeout(startRec, 300); else chip("#st-mic", "off", "MIC"); };
}
function heard(t) {
  const m = t.match(WAKE);
  if (m) {
    const cmd = t.slice(m.index + m[0].length).trim();
    if (cmd) run(cmd); else say("Yes, sir?");
  } else if (Date.now() < awakeUntil) run(t);
}
function syncMicBtn() { const b = $("#btn-mic"); b.textContent = micOn ? "Mic on" : "Mic off"; b.classList.toggle("off", !micOn); }
function setMic(on) {
  micOn = !!on && !!rec;
  syncMicBtn();
  if (micOn) startRec(); else { awakeUntil = 0; try { rec?.stop(); } catch { /* idle */ } }
  refreshState();
}

// ------------------------------------------------------------------ hands
const MP = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
const MODEL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";
const BONES = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
const hands = new Map(); // id -> {x, y, pinched, seen, el, hot, tapAt}
let landmarker = null, lastVideoTime = -1, delegate = "-";

async function setupCamera() {
  try {
    // A small picture is plenty for hand tracking and far lighter on the PC.
    video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 }, facingMode: "user" }, audio: false });
    await video.play();
    chip("#st-cam", "on", "CAMERA");
    return true;
  } catch (e) {
    console.warn("camera failed", e);
    const why = { NotAllowedError: "CAMERA BLOCKED - ALLOW IT IN CHROME", NotReadableError: "CAMERA BUSY - CLOSE OTHER CAMERA APPS",
      NotFoundError: "NO CAMERA FOUND", AbortError: "CAMERA FAILED TO START" }[e.name] || "CAMERA ERROR: " + e.name;
    chip("#st-cam", "err", why);
    return false;
  }
}
async function setupHands() {
  try {
    const { FilesetResolver, HandLandmarker } = await import(MP + "/vision_bundle.mjs");
    const files = await FilesetResolver.forVisionTasks(MP + "/wasm");
    // One hand only: looking for a second hand on every frame doubled the work on this PC.
    const make = (delegate) => HandLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: MODEL, delegate }, runningMode: "VIDEO", numHands: 1,
      minHandDetectionConfidence: .6, minTrackingConfidence: .6,
    });
    const bench = async (lm) => { // average time of a few checks, after one warm-up
      let total = 0;
      for (let i = 0; i < 5; i++) {
        await new Promise(requestAnimationFrame);
        const t = performance.now();
        lm.detectForVideo(video, t);
        if (i) total += performance.now() - t;
      }
      return total / 4;
    };
    const saved = localStorage.getItem("jarvis.delegate");
    for (const d of saved === "CPU" ? ["CPU", "GPU"] : ["GPU", "CPU"]) {
      try {
        const lm = await make(d);
        if (saved) { landmarker = lm; delegate = d; break; } // already measured on an earlier run
        const ms = await bench(lm);
        if (!landmarker || ms < detectCost) { landmarker?.close(); landmarker = lm; delegate = d; detectCost = ms; }
        else lm.close();
      } catch (e) { console.warn(d + " hand engine failed", e); }
    }
    if (!landmarker) throw new Error("no hand engine");
    localStorage.setItem("jarvis.delegate", delegate);
    chip("#st-hand", "on", "HANDS");
    requestAnimationFrame(handLoop);
  } catch (e) { console.warn("hand tracking unavailable", e); chip("#st-hand", "err", "HANDS OFFLINE"); }
}
function resize() { canvas.width = innerWidth; canvas.height = innerHeight; }
addEventListener("resize", resize); resize();

const PINCH_ON = .36, PINCH_OFF = .55; // thumb-to-index gap as a share of palm size
const probe = { min: 9, max: 0, pinches: 0, hit: "-" }; // what the tracker saw lately, for the health report
let nextDetect = 0, detectCost = 30; // ms; tracking paces itself to what this PC can manage
function handLoop() {
  requestAnimationFrame(handLoop);
  const t0 = performance.now();
  if (document.hidden || t0 < nextDetect || video.readyState < 2 || video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  let res;
  try { res = landmarker.detectForVideo(video, t0); } catch { return; }
  detectCost += (performance.now() - t0 - detectCost) * .25;
  nextDetect = t0 + Math.min(400, Math.max(50, detectCost * 1.5)); // leave a third of the time for drawing
  // The video is mirrored and fills the window ("cover"), so map landmarks the same way.
  const vw = video.videoWidth, vh = video.videoHeight, k = Math.max(innerWidth / vw, innerHeight / vh);
  const dw = vw * k, dh = vh * k, ox = (innerWidth - dw) / 2, oy = (innerHeight - dh) / 2;
  const now = performance.now(), seen = new Set();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  (res.landmarks || []).forEach((lm, i) => {
    const id = "hand" + i; // not the left/right label: it can flip mid-drag and drop the grip
    seen.add(id);
    const pts = lm.map((p) => [ox + (1 - p.x) * dw, oy + p.y * dh]);
    const d = (a, b) => Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]);
    const ratio = d(4, 8) / Math.max(d(0, 9), d(5, 17), 1);
    let h = hands.get(id);
    const tx = (pts[4][0] + pts[8][0]) / 2, ty = (pts[4][1] + pts[8][1]) / 2;
    if (!h) {
      const el = document.createElement("div"); el.className = "cursor"; document.body.appendChild(el);
      h = { x: tx, y: ty, pinched: false, el, hot: null, tapAt: 0 }; hands.set(id, h);
    }
    h.seen = now;
    h.x += (tx - h.x) * .75; h.y += (ty - h.y) * .75;
    const was = h.pinched;
    probe.min = Math.min(probe.min, ratio); probe.max = Math.max(probe.max, ratio);
    h.pinched = was ? ratio < PINCH_OFF : ratio < PINCH_ON; // two thresholds so the grip does not flicker
    if (h.pinched && !was) probe.pinches++;
    drawHand(pts, h.pinched);
    h.el.style.transform = `translate(${h.x}px, ${h.y}px)`;
    h.el.classList.toggle("pinch", h.pinched);
    if (h.pinched && !was) { if (now - h.tapAt > 450) { h.tapAt = now; pDown(id, h.x, h.y, true); } }
    else if (h.pinched) pMove(id, h.x, h.y);
    else if (was) pUp(id);
    const hot = h.pinched ? null : targetAt(h.x, h.y)?.closest("[data-tap]") || null;
    if (hot !== h.hot) { h.hot?.classList.remove("hot"); hot?.classList.add("hot"); h.hot = hot; }
  });
  for (const [id, h] of hands) {
    if (now - h.seen > Math.max(450, detectCost * 9)) { pUp(id); h.hot?.classList.remove("hot"); h.el.remove(); hands.delete(id); }
  }
}
function drawHand(pts, pinched) {
  ctx.lineWidth = 2; ctx.strokeStyle = "rgba(94,231,255,.8)";
  ctx.beginPath();
  for (const [a, b] of BONES) { ctx.moveTo(pts[a][0], pts[a][1]); ctx.lineTo(pts[b][0], pts[b][1]); }
  ctx.stroke();
  ctx.fillStyle = pinched ? "#fff" : "#5ee7ff";
  for (const i of [4, 8, 12, 16, 20]) { ctx.beginPath(); ctx.arc(pts[i][0], pts[i][1], 4, 0, 7); ctx.fill(); }
}

// ------------------------------------------------------------------ claps
// One clap wakes Jarvis (no need to say his name); two quick claps put him to sleep.
// A clap is a sudden loud spike that dies away at once; speech and music stay loud for longer.
const CLAP = { level: .22, overFloor: 7, gapMin: 120, gapMax: 600 };
const clapProbe = { peak: 0, claps: 0 };
async function setupClaps() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    audio = audio || new AudioContext();
    const an = audio.createAnalyser();
    an.fftSize = 1024;
    audio.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    let floor = .01, onset = null, lastOnset = 0, first = 0, singleTimer = null, quietUntil = 0;
    setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let level = 0;
      for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > level) level = v; }
      const now = performance.now();
      if (speaking) quietUntil = now + 400; // never react to Jarvis's own voice
      if (now < quietUntil) { onset = null; return; }
      clapProbe.peak = Math.max(clapProbe.peak, level);
      if (onset) {
        onset.peak = Math.max(onset.peak, level);
        if (now - onset.t >= 130) { // has it died away already? then it was a clap
          if (level < onset.peak * .35) clapHeard(onset.t);
          onset = null;
        }
        return;
      }
      if (level > Math.max(CLAP.level, floor * CLAP.overFloor) && now - lastOnset > CLAP.gapMin) { onset = { t: now, peak: level }; lastOnset = now; }
      else floor += (level - floor) * .03;
    }, 20);
    function clapHeard(t) {
      clapProbe.claps++;
      if (first && t - first < CLAP.gapMax) { clearTimeout(singleTimer); first = 0; clapTwice(); return; }
      first = t;
      singleTimer = setTimeout(() => { first = 0; clapOnce(); }, CLAP.gapMax);
    }
    chip("#st-clap", "on", "CLAP");
  } catch (e) { console.warn("clap detection unavailable", e); chip("#st-clap", "err", "CLAP OFF"); }
}
function clapOnce() {
  if (!micOn) setMic(true);
  awakeUntil = Date.now() + 8000;
  say("Yes, sir?");
}
function clapTwice() {
  if (!micOn) return; // already asleep
  setMic(false);
  say("Going quiet, sir. Clap once to wake me.");
}

window.jarvis = { pDown, pMove, pUp, panels, run };

// Health report: lets the server (and whoever is debugging) see how the page is doing.
let frames = 0;
(function tick() { frames++; requestAnimationFrame(tick); })();
setInterval(() => {
  if (!started) return;
  const fps = Math.round(frames / 3); frames = 0;
  const body = { cam: $("#st-cam").textContent, mic: $("#st-mic").textContent, hands: $("#st-hand").textContent,
    fps, trackMs: Math.round(detectCost), delegate, handsSeen: hands.size, video: video.videoWidth + "x" + video.videoHeight,
    state: document.body.dataset.state, hidden: document.hidden,
    clapPeak: clapProbe.peak.toFixed(2), claps: clapProbe.claps,
    gapMin: probe.min === 9 ? "-" : probe.min.toFixed(2), gapMax: probe.max.toFixed(2), pinches: probe.pinches, hit: probe.hit };
  probe.min = 9; probe.max = 0; probe.pinches = 0; probe.hit = "-"; clapProbe.peak = 0; clapProbe.claps = 0;
  fetch("/api/diag", { method: "POST", headers: { "Content-Type": "application/json", "X-Jarvis": "1" }, body: JSON.stringify(body) }).catch(() => {});
}, 3000); // handy for testing from the console

// ------------------------------------------------------------------ start
$("#btn-start").addEventListener("click", async () => {
  $("#start").remove();
  started = true;
  setupRec();
  setMic(true);
  setupClaps();
  const hr = new Date().getHours();
  say(`Good ${hr < 12 ? "morning" : hr < 17 ? "afternoon" : "evening"}, sir. All systems online.`);
  if (await setupCamera()) { chip("#st-hand", "off", "HANDS LOADING"); setTimeout(setupHands, 2500); } // let the greeting finish first
  else chip("#st-hand", "off", "HANDS");
});
