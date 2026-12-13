/* PitWall Box dashboard: data loading, playback + live loop, rendering, alerts. */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const SVG_NS = "http://www.w3.org/2000/svg";
  const RENDER_EVERY_MS = 200;
  const MAX_ALERT_WINDOW_S = 120;  // skip alerts when jumping further than this
  const TOAST_MS = 3000;
  const MAX_TOASTS = 3;
  const LIVE_POLL_MS = 2000;
  const LIVE_DELAY_S = 4;          // stay this far behind the newest data so motion is smooth
  const COMPOUND = {
    SOFT: ["S", "var(--soft)"], MEDIUM: ["M", "var(--medium)"], HARD: ["H", "var(--hard)"],
    INTERMEDIATE: ["I", "var(--inter)"], WET: ["W", "var(--wet)"],
  };
  const STATUS_TEXT = {
    PRE: "PRE-SESSION", GREEN: "GREEN FLAG", YELLOW: "YELLOW FLAG", DOUBLE_YELLOW: "DOUBLE YELLOW",
    SC: "SAFETY CAR", SC_ENDING: "SAFETY CAR IN THIS LAP", VSC: "VIRTUAL SAFETY CAR",
    RED: "RED FLAG", CHEQUERED: "CHEQUERED FLAG",
  };
  const SHORT = { "Practice 1": "FP1", "Practice 2": "FP2", "Practice 3": "FP3", "Qualifying": "Qualifying",
    "Sprint Qualifying": "Sprint Quali", "Sprint Shootout": "Sprint Shootout", "Sprint": "Sprint", "Race": "Race" };
  const PERIOD_NAME = { SC: "SAFETY CAR", VSC: "VIRTUAL SAFETY CAR", RED: "RED FLAG" };
  const INCIDENT_ICON = { sc: "🟨", vsc: "🟧", red: "🟥", penalty: "⚖️", stopped: "⛔", incident: "⚠️" };
  const VIEWS = ["leaderboard", "map", "driver", "trace", "control", "champ", "grid"]; // session tabs, keys 1-7
  const ALL_VIEWS = [...VIEWS, "season"];
  const TEAM_FILLER = new Set(["F1", "TEAM", "RACING", "FORMULA", "ONE", "GP", "SCUDERIA", "BWT", "VISA", "CASH", "APP",
    "STAKE", "KICK", "MOTORSPORT", "MOTORSPORTS", "ENGINEERING", "AMG", "PETRONAS", "ARAMCO", "COGNIZANT", "MONEYGRAM"]);

  const store = {
    get(k, d) { try { const v = localStorage.getItem("pitwall." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("pitwall." + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };

  const state = {
    engine: null, bundle: null, t: 0, playing: false, speed: 10, lastFrame: 0, lastRender: 0,
    lastStatus: null, view: "leaderboard",
    favorite: store.get("favorite", null), focus: store.get("favorite", null),
    sound: false, audio: null, rows: new Map(), mode: "standalone",
    map: null, mapView: { k: 1, cx: 0, cy: 0, follow: false },
    live: null, embedded: null, meetings: new Map(),
    champ: new Map(), // session key -> {data} | {error} | {loading}
    anaTab: "trace", h2h: null,
    season: null, seasonError: null, seasonChart: "drivers", progMode: "points", progHidden: new Set(),
    champAuto: store.get("champAuto", true), champFrozenT: null, champLeader: null, champClinched: false,
  };
  const CHAMP_REFRESH_MS = 60000; // re-check official standings this often while live

  /** OpenF1 writes names like "Max VERSTAPPEN"; show them as "Max Verstappen". */
  function niceName(name) {
    return String(name || "").split(" ").map((w) => (w.length > 1 && w === w.toUpperCase() && /[A-Z]/.test(w)
      ? w[0] + w.slice(1).toLowerCase() : w)).join(" ");
  }

  // ---------- formatting ----------
  function fmtLap(s) {
    if (s == null) return "—";
    const m = Math.floor(s / 60), r = s - m * 60;
    return `${m}:${r.toFixed(3).padStart(6, "0")}`;
  }
  function fmtGap(v, isLeader) {
    if (isLeader) return "LEADER";
    if (v == null) return "—";
    return typeof v === "number" ? `+${v.toFixed(3)}` : String(v);
  }
  function fmtClock(s) {
    const neg = s < 0; s = Math.abs(Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const body = h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
    return (neg ? "−" : "") + body;
  }
  function fmtDur(s) { const m = Math.floor(s / 60); return `${m}m ${String(Math.round(s - m * 60)).padStart(2, "0")}s`; }
  const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const compassPoint = (deg) => (deg == null ? "" : COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8]);
  const fmtPts = (p) => (Number.isInteger(p) ? String(p) : p.toFixed(1));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- team badges (team colour + short code; no trademarked logos) ----------
  const TEAM_CODE = {
    "red bull racing": "RBR", "red bull": "RBR", "racing bulls": "RCB", "rb f1 team": "RCB", "visa cash app rb": "RCB",
    "mercedes": "MER", "ferrari": "FER", "mclaren": "MCL", "aston martin": "AMR", "alpine": "ALP", "alpine f1 team": "ALP",
    "williams": "WIL", "haas f1 team": "HAA", "haas": "HAA", "audi": "AUD", "kick sauber": "SAU", "sauber": "SAU",
    "cadillac": "CAD", "cadillac f1 team": "CAD", "cadillac formula 1 team": "CAD",
    "bwt alpine f1 team": "ALP", "aston martin aramco f1 team": "AMR", "audi revolut f1 team": "AUD", "scuderia ferrari hp": "FER",
    "tgr haas f1 team": "HAA", "mclaren mastercard f1 team": "MCL", "mercedes-amg petronas f1 team": "MER",
    "visa cash app racing bulls f1 team": "RCB", "oracle red bull racing": "RBR", "atlassian williams f1 team": "WIL",
  };
  function teamAbbr(team) {
    const known = TEAM_CODE[String(team || "").toLowerCase().trim()];
    if (known) return known;
    const words = String(team || "").toUpperCase().split(/[\s\-]+/).filter((w) => w && !TEAM_FILLER.has(w));
    if (!words.length) return (team || "?").slice(0, 3).toUpperCase();
    if (words.length === 1) return words[0].slice(0, 3);
    return words.slice(0, 3).map((w) => w[0]).join("");
  }
  function inkFor(hex) {
    const h = String(hex || "888888").replace("#", "");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
    return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#0b0d12" : "#ffffff";
  }
  /** A team colour that stays visible as a line on the current background (darkens pale colours in light mode, lightens dark ones in dark mode). */
  function lineColor(hex) {
    const h = String(hex || "888888").replace("#", "");
    let [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const dark = document.documentElement.dataset.theme === "dark";
    const mix = (to, f) => [r, g, b] = [r, g, b].map((v) => Math.round(v + (to - v) * f));
    if (!dark && lum > 170) mix(0, Math.min(0.6, (lum - 120) / 200));
    if (dark && lum < 70) mix(255, Math.min(0.6, (110 - lum) / 160));
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  }
  // Optional team logos: files you add to frontend/logos (see logos.example.json).
  const normTeam = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  function logoFor(team) {
    if (!state.logos || !state.logos.size) return null;
    const n = normTeam(team);
    if (!n) return null;
    if (state.logos.has(n)) return state.logos.get(n);
    for (const [k, url] of state.logos) if (n.includes(k) || k.includes(n)) return url; // "Red Bull" ~ "Red Bull Racing"
    return null;
  }

  function badge(team, color) {
    const logo = logoFor(team);
    if (logo) return `<span class="tlogo" style="--c:#${esc(color || "888888")}" title="${esc(team)}"><img src="${logo}" alt="${esc(team)}"></span>`;
    return `<span class="tbadge" style="--c:#${esc(color || "888888")};--fg:${inkFor(color)}" title="${esc(team)}">${esc(teamAbbr(team))}</span>`;
  }

  /** Team logo for tables/cards; a colour swatch until a logo file is added. */
  function teamLogo(team, color, size = "") {
    const logo = logoFor(team);
    if (logo) return `<span class="logo-slot ${size}" title="${esc(team)}"><img src="${logo}" alt="${esc(team)}"></span>`;
    return `<span class="logo-slot swatch ${size}" style="--c:#${esc(color || "888888")}" title="${esc(team)} (add a logo file to show it here)"></span>`;
  }
  /** Driver code in a box of the team colour. */
  function codeBox(code, color) {
    return `<span class="codebox" style="--c:#${esc(color || "888888")};--fg:${inkFor(color)}">${esc(code)}</span>`;
  }
  const teamName = (x) => x.display_name || x.team_name || x.team || x.constructor || x.name;

  /** Official 2026 entrant names, keyed by the short names OpenF1 / Jolpica use. */
  const TEAM_FULL = {
    "alpine": "BWT Alpine F1 Team", "alpine f1 team": "BWT Alpine F1 Team",
    "aston martin": "Aston Martin Aramco F1 Team",
    "audi": "Audi Revolut F1 Team", "kick sauber": "Audi Revolut F1 Team", "sauber": "Audi Revolut F1 Team",
    "cadillac": "Cadillac Formula 1 Team", "cadillac f1 team": "Cadillac Formula 1 Team",
    "ferrari": "Scuderia Ferrari HP",
    "haas": "TGR Haas F1 Team", "haas f1 team": "TGR Haas F1 Team",
    "mclaren": "McLaren Mastercard F1 Team",
    "mercedes": "Mercedes-AMG Petronas F1 Team",
    "racing bulls": "Visa Cash App Racing Bulls F1 Team", "rb f1 team": "Visa Cash App Racing Bulls F1 Team", "rb": "Visa Cash App Racing Bulls F1 Team",
    "red bull racing": "Oracle Red Bull Racing", "red bull": "Oracle Red Bull Racing",
    "williams": "Atlassian Williams F1 Team",
  };
  const fullTeamName = (x) => { const n = teamName(x); return TEAM_FULL[String(n || "").toLowerCase().trim()] || n; };

  /** Load logos: embedded in a standalone page, or the image files in frontend/logos (via the bridge). */
  async function loadLogos() {
    const found = new Map();
    let list = window.PITWALL_LOGOS || null;
    const src = window.PITWALL_STATIC ? window.PITWALL_STATIC + "logos.json" : "/api/logos";
    if (!list) { try { const r = await fetch(src); if (r.ok) list = await r.json(); } catch { /* none */ } }
    for (const [name, url] of Object.entries(list || {})) if (normTeam(name)) found.set(normTeam(name), url);
    state.logos = found;
    if (found.size) { state.rows.forEach((el) => el.remove()); state.rows.clear(); render(true); }
  }

  /** Driver headshots (frontend/drivers/<CODE>.jpg), embedded in standalone pages. */
  async function loadFaces() {
    let list = window.PITWALL_FACES || null;
    const src = window.PITWALL_STATIC ? window.PITWALL_STATIC.replace(/data\/?$/, "") + "drivers/drivers.json" : "drivers/drivers.json";
    if (!list) { try { const r = await fetch(src); if (r.ok) list = await r.json(); } catch { /* none */ } }
    state.faces = new Map(Object.entries(list || {}).map(([k, v]) => [k.toUpperCase(), v]));
    if (state.faces.size) render(true);
  }
  function face(code, cls = "", color = "") {
    const url = state.faces && state.faces.get(String(code || "").toUpperCase());
    return url ? `<img class="face ${cls}" src="${url}" alt="${esc(code)}" loading="lazy"${color ? ` style="--c:#${esc(color)}"` : ""}>` : "";
  }

  // ---------- sound + toasts ----------
  function beep(pattern) {
    if (!state.sound || !state.audio) return;
    const ctx = state.audio; let at = ctx.currentTime;
    for (const [freq, dur] of pattern) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "square"; o.frequency.value = freq;
      g.gain.setValueAtTime(0.06, at); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      o.connect(g).connect(ctx.destination); o.start(at); o.stop(at + dur);
      at += dur + 0.05;
    }
  }

  function toast(title, body, cls = "", sticky = false) {
    const el = document.createElement("div");
    el.className = "toast " + cls;
    el.title = "Click to dismiss";
    el.innerHTML = `<span class="toast-x">✕</span><b>${esc(title)}</b>${esc(body)}`;
    el.addEventListener("click", () => el.remove());
    $("toasts").prepend(el);
    const all = $("toasts").children;
    for (let i = all.length - 1; i >= 5; i--) if (!all[i].classList.contains("sticky")) all[i].remove();
    if (sticky) el.classList.add("sticky");
    if (!sticky) setTimeout(() => el.remove(), TOAST_MS);
    while ($("toasts").children.length > MAX_TOASTS) $("toasts").lastChild.remove();
  }

  state.pulses = new Map();   // car number -> time the "just overtook" pulse ends
  function processAlerts(from, to) {
    if (from == null || to <= from || to - from > MAX_ALERT_WINDOW_S) return;
    const eng = state.engine;
    for (const ev of eng.eventsBetween(from, to)) {
      if (ev.kind === "fastest") {
        const beat = ev.prev ? ` · beats ${ev.prev.code === ev.code ? "own" : ev.prev.code + "'s"} ${fmtLap(ev.prev.time)}` : "";
        toast("⏱ FASTEST LAP", `${ev.code}  ${fmtLap(ev.time)} on lap ${ev.lap}${beat}`, "purple");
        beep([[1175, 0.07], [1568, 0.1]]);
        continue;
      }
      if (ev.kind === "overtake") {
        toast("OVERTAKE", `${ev.byCode} passes ${ev.passedCode} for P${ev.position} · lap ${ev.lap}`, "overtake");
        state.pulses.set(ev.by, performance.now() + 2600);
        continue;
      }
      if (ev.kind === "weather") {
        if (ev.rain) { toast("🌧 RAIN", "Rain reported at the track", "pit"); beep([[520, 0.15], [520, 0.15], [520, 0.15]]); }
        else toast("☀️ DRY", "Rain has stopped", "green");
        continue;
      }
      if (ev.kind === "pit") {
        if (ev.num === state.favorite) {
          const d = eng.drivers.find((x) => x.num === ev.num);
          toast("YOUR DRIVER IS PITTING", `${d ? d.code : ev.num}, lap ${ev.lap}` + (ev.duration ? ` (${ev.duration.toFixed(1)} s in the pit lane)` : ""), "pit");
          beep([[880, 0.08], [880, 0.08]]);
        }
        continue;
      }
      const msg = (ev.message || "").toUpperCase();
      if (ev.category === "SafetyCar" && msg.includes("DEPLOYED")) {
        toast(msg.includes("VIRTUAL") ? "VIRTUAL SAFETY CAR" : "SAFETY CAR", ev.message, "yellow");
        beep([[660, 0.2], [440, 0.3]]);
      } else if (ev.flag === "RED") {
        toast("RED FLAG", ev.message); beep([[300, 0.5], [300, 0.5]]);
      } else if (ev.flag === "CHEQUERED") {
        toast("CHEQUERED FLAG", eng.sessionType === "Qualifying" ? "End of the segment" : "The session is over", "green");
        beep([[523, 0.15], [659, 0.15], [784, 0.3]]);
      } else if (ev.flag === "YELLOW" || ev.flag === "DOUBLE YELLOW") {
        toast(ev.flag, ev.message, "yellow"); beep([[700, 0.1]]);
      } else if (ev.flag === "GREEN" && state.lastStatus && state.lastStatus !== "PRE") {
        toast("GREEN FLAG", ev.message, "green"); beep([[990, 0.12]]);
      } else if (/PENALTY|INVESTIGATION|STOPPED|NOTED|DEBRIS|DELETED/.test(msg)) {
        toast(/PENALTY/.test(msg) ? "STEWARDS" : /DELETED/.test(msg) ? "LAP DELETED" : "INCIDENT", ev.message);
      }
    }
  }

  // ---------- per-render session data ----------
  /** Rows for the current session in "classification" order (race, qualifying or practice). */
  function sessionView(s) {
    const eng = state.engine;
    if (eng.sessionType === "Qualifying") { const q = eng.qualifyingAt(s.t); return { kind: "quali", q, rows: q.rows }; }
    if (eng.sessionType === "Practice") { const p = eng.practiceAt(s.t); return { kind: "practice", rows: p.rows }; }
    return { kind: "race", rows: s.rows };
  }

  /** "17/50", or just "17" while live (the race distance isn't in the timing data until it ends). */
  function lapOf(s) {
    const known = !state.live || s.track.status === "CHEQUERED";
    return known && s.totalLaps ? `${s.lap}/${s.totalLaps}` : String(s.lap);
  }

  // ---------- header / flag bar ----------
  function renderHeader(s, sv) {
    const eng = state.engine;
    if (sv.kind === "race") {
      $("lapLabel").textContent = "LAP";
      $("lapValue").textContent = s.lap;
      $("lapTotal").textContent = lapOf(s).includes("/") ? "/" + s.totalLaps : "";
    } else if (sv.kind === "quali") {
      $("lapLabel").textContent = "SESSION";
      $("lapValue").textContent = sv.q.prefix + sv.q.segment;
      $("lapTotal").textContent = sv.q.finished ? " ✓" : sv.q.running ? "" : " ⏸";
    } else {
      $("lapLabel").textContent = SHORT[eng.session.name] || "PRACTICE";
      $("lapValue").textContent = fmtClock(Math.max(0, s.t - eng.sessionStartT));
      $("lapTotal").textContent = "";
    }
    const zero = sv.kind === "race" ? eng.raceStartT : eng.sessionStartT;
    $("raceClock").textContent = fmtClock(s.t - zero);
    $("timecode").textContent = fmtClock(s.t - zero);

    $("flagbar").dataset.status = s.track.status;
    let text = STATUS_TEXT[s.track.status] || s.track.status;
    if (sv.kind === "quali" && s.track.status === "CHEQUERED" && !sv.q.finished) text = `END OF ${sv.q.prefix}${sv.q.segment - 1}`;
    if ((s.track.status === "YELLOW" || s.track.status === "DOUBLE_YELLOW") && s.track.yellowSectors.length) {
      text += " · " + s.track.yellowSectors.map((y) => "S" + y.sector).join(" ");
    }
    $("flagText").textContent = text;
    const w = eng.weatherAt(s.t);
    $("wxStrip").hidden = !w;
    if (w) {
      $("wxStrip").innerHTML = `<span class="${w.rain ? "wx-rain" : ""}" title="${w.rain ? "Rain" : "Dry"}">${w.rain ? "🌧 RAIN" : "☀️ DRY"}</span>` +
        `<span title="Track temperature">Track <b>${w.track != null ? w.track.toFixed(1) : "–"}°</b></span>` +
        `<span title="Air temperature">Air <b>${w.air != null ? w.air.toFixed(1) : "–"}°</b></span>` +
        `<span title="Humidity">💧 ${w.humidity != null ? Math.round(w.humidity) : "–"}%</span>` +
        `<span title="Wind speed and the direction it blows from">💨 ${w.wind != null ? w.wind.toFixed(1) : "–"} m/s ${compassPoint(w.windDir)}</span>`;
    }
    $("flagMsg").textContent = s.track.lastMessage || "";
    const neutral = ["SC", "SC_ENDING", "VSC", "RED"].includes(s.track.status);
    for (const led of document.querySelectorAll(".led")) {
      const sec = Number(led.dataset.sector);
      const y = s.track.yellowSectors.find((x) => x.sector === sec);
      led.className = "led" + (s.track.status === "PRE" || s.track.status === "CHEQUERED" ? " off"
        : neutral ? " yellow" : y ? (y.flag === "DOUBLE YELLOW" ? " double" : " yellow") : "");
    }
  }

  // ---------- timing: race leaderboard ----------
  function tyreHtml(r) {
    if (!r.compound) return '<span class="muted">—</span>';
    const [letter, color] = COMPOUND[r.compound] || ["?", "var(--muted)"];
    return `<span class="tyre"><span class="tyre-dot" style="--c:${color}">${letter}</span><span>${r.tyreAge ?? ""}</span></span>`;
  }
  function statusTag(r) {
    if (r.finished) return '<span class="tag fin">FIN</span>';
    if (r.retired) return '<span class="tag out">OUT</span>';
    if (r.inPit) return '<span class="tag pit">PIT</span>';
    return "<span></span>";
  }

  function renderTiming(s, sv) {
    $("raceTable").hidden = sv.kind !== "race";
    $("sessTable").hidden = sv.kind === "race";
    if (sv.kind === "race") renderLeaderboard(s);
    else if (sv.kind === "quali") renderQuali(sv.q);
    else renderPractice(sv.rows);
  }

  function renderLeaderboard(s) {
    const body = $("lbBody");
    const rowH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--row-h")) || 40;
    const pts = state.engine.projectedPoints(s);
    body.style.height = s.rows.length * rowH + "px";
    s.rows.forEach((r, i) => {
      let el = state.rows.get(r.num);
      if (!el) {
        el = document.createElement("div");
        el.className = "lb-row";
        el.style.cursor = "pointer";
        el.addEventListener("click", () => { setFocus(r.num); setView("driver"); });
        body.appendChild(el);
        state.rows.set(r.num, el);
      }
      el.style.setProperty("--team", "#" + r.color);
      el.style.transform = `translateY(${i * rowH}px)`;
      el.classList.toggle("fav", r.num === state.favorite);
      el.classList.toggle("pitting", r.inPit);
      el.style.opacity = r.retired ? 0.5 : 1;
      const chg = r.posChange > 0 ? `<span class="chg up">▲${r.posChange}</span>`
        : r.posChange < 0 ? `<span class="chg down">▼${-r.posChange}</span>` : '<span class="chg same">–</span>';
      const isFastest = s.fastest && s.fastest.num === r.num;
      const p = pts ? pts.get(r.num) : 0;
      el.innerHTML =
        `<span class="pos">${r.position}</span>${chg}` +
        `<span class="drv">${badge(r.team, r.color)}<b>${esc(r.code)}</b><small>${esc(r.team)}</small></span>` +
        `<span class="num">${r.retired ? "OUT" : fmtGap(r.gap, i === 0)}</span>` +
        `<span class="num">${i === 0 || r.retired ? "" : fmtGap(r.interval, false)}</span>` +
        `<span class="num">${fmtLap(r.lastLap)}</span>` +
        `<span class="num ${isFastest ? "purple" : ""}">${fmtLap(r.best)}</span>` +
        `${tyreHtml(r)}<span class="num">${r.pitCount}</span>` +
        `<span class="num ${p ? "pts-pos" : "muted"}">${p ? "+" + p : ""}</span>${statusTag(r)}`;
    });
  }

  // ---------- timing: qualifying ----------
  function renderQuali(q) {
    const segLabel = (i) => q.prefix + (i + 1);
    const head = `<div class="sess-head"><b>${q.finished ? "QUALIFYING RESULT" : segLabel(q.segment - 1) + (q.running ? " · LIVE" : " · WAITING")}</b>` +
      `<span class="hint">${q.elim} cars knocked out in ${segLabel(0)} and ${segLabel(1)} · red rows = in the drop zone · dashed line = cut-off · purple = fastest in the segment · deleted laps don't count</span></div>`;
    let cutDone = false;
    const rows = q.rows.map((r) => {
      const qs = [0, 1, 2].map((i) => {
        const v = r.q[i];
        const cls = v != null && v === q.segBest[i] ? "seg-best" : i === q.segment - 1 && !r.out ? "seg-cur" : "muted";
        const blank = (r.out && i >= r.out) || i > q.segment - 1;
        return `<td class="num ${cls}">${v == null ? (blank ? "" : "—") : fmtLap(v)}</td>`;
      }).join("");
      const status = r.out ? `<span class="st-out">OUT ${segLabel(r.out - 1)}</span>`
        : r.onTrack ? '<span class="st-track">ON TRACK</span>' : '<span class="st-pit">PIT</span>';
      let cls = r.out ? "out" : r.danger ? "danger" : "";
      if (r.danger && !cutDone) { cls += " cut"; cutDone = true; }
      return `<tr class="${cls}" data-num="${r.num}" style="--team:#${r.color}"><td>${r.position}</td>` +
        `<td><span class="drvcell">${badge(r.team, r.color)}<b>${esc(r.code)}</b><small>${esc(r.name)}</small></span></td>` +
        `${qs}<td class="num">${r.gap == null ? "" : r.gap === 0 ? "POLE" : "+" + r.gap.toFixed(3)}</td>` +
        `<td class="num">${r.laps}</td><td>${tyreHtml(r)}</td><td>${status}</td></tr>`;
    }).join("");
    $("sessTable").innerHTML = head +
      `<table class="sess-table"><thead><tr><th>POS</th><th>DRIVER</th><th class="num">${segLabel(0)}</th><th class="num">${segLabel(1)}</th>` +
      `<th class="num">${segLabel(2)}</th><th class="num">GAP</th><th class="num">LAPS</th><th>TYRE</th><th>STATUS</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  // ---------- timing: practice ----------
  function renderPractice(rows) {
    const name = SHORT[state.engine.session.name] || state.engine.session.name;
    const head = `<div class="sess-head"><b>${esc(name)}</b><span class="hint">Ranked by best valid lap · long run = average of 5+ back-to-back laps (out/in laps removed)</span></div>`;
    const body = rows.map((r) => {
      const status = r.onTrack ? '<span class="st-track">ON TRACK</span>' : '<span class="st-pit">PIT</span>';
      const lr = r.longRun ? `${fmtLap(r.longRun.avg)} <span class="muted">×${r.longRun.laps}</span>` : '<span class="muted">—</span>';
      return `<tr data-num="${r.num}" style="--team:#${r.color}"><td>${r.position}</td>` +
        `<td><span class="drvcell">${badge(r.team, r.color)}<b>${esc(r.code)}</b><small>${esc(r.name)}</small></span></td>` +
        `<td class="num ${r.position === 1 && r.best != null ? "seg-best" : ""}">${fmtLap(r.best)}</td>` +
        `<td class="num">${r.gap == null ? "" : r.gap === 0 ? "" : "+" + r.gap.toFixed(3)}</td><td class="num">${r.laps}</td>` +
        `<td class="num">${fmtLap(r.lastLap)}</td><td class="num">${lr}</td><td>${tyreHtml(r)}</td><td>${status}</td></tr>`;
    }).join("");
    $("sessTable").innerHTML = head +
      `<table class="sess-table"><thead><tr><th>POS</th><th>DRIVER</th><th class="num">BEST</th><th class="num">GAP</th><th class="num">LAPS</th>` +
      `<th class="num">LAST</th><th class="num">LONG RUN</th><th>TYRE</th><th>STATUS</th></tr></thead><tbody>${body}</tbody></table>`;
  }

  // ---------- track map ----------
  function smoothClosedPath(pts) {
    const n = pts.length;
    if (n < 3) return "";
    let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      d += `C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
    }
    return d + "Z";
  }

  /** Open Catmull-Rom curve through pts[i0..i1] (indices wrap), matching smoothClosedPath. */
  function smoothSegment(pts, i0, i1) {
    const n = pts.length, at = (k) => pts[((k % n) + n) % n];
    let d = `M${at(i0)[0].toFixed(1)},${at(i0)[1].toFixed(1)}`;
    for (let i = i0; i < i1; i++) {
      const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      d += `C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
    }
    return d;
  }

  /** Unit tangent and outward normal (away from the track's centre) at outline index i. */
  function trackFrame(pts, i, centre) {
    const n = pts.length, a = pts[(i - 2 + n) % n], b = pts[(i + 2) % n];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const tx = (b[0] - a[0]) / len, ty = (b[1] - a[1]) / len;
    let nx = -ty, ny = tx;
    const p = pts[i % n];
    if ((p[0] - centre[0]) * nx + (p[1] - centre[1]) * ny < 0) { nx = -nx; ny = -ny; }
    return { tx, ty, nx, ny, angle: Math.atan2(ty, tx) * 180 / Math.PI };
  }

  function buildMap(keepView = false) {
    const eng = state.engine, svg = $("trackSvg"), bg = $("trackBg");
    svg.innerHTML = "";
    bg.innerHTML = "";
    $("mapLegend").hidden = true;
    state.map = null;
    const outline = eng.track ? eng.track.outline : null;
    $("mapEmpty").hidden = !!(outline && eng.hasLocations);
    if (!outline || !eng.hasLocations) return;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of outline) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    const span = Math.max(maxX - minX, maxY - minY) || 1;
    const pad = span * 0.09;
    const project = (x, y) => [x - minX + pad, maxY - y + pad]; // screen y grows downward
    const W = maxX - minX + 2 * pad, H = maxY - minY + 2 * pad;
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    bg.setAttribute("preserveAspectRatio", "xMidYMid meet");

    const pts = outline.map(([x, y]) => project(x, y));
    const n = pts.length;
    const d = smoothClosedPath(pts);
    const stroke = span / 55;
    const centre = [pts.reduce((a, p) => a + p[0], 0) / n, pts.reduce((a, p) => a + p[1], 0) / n];

    // Sector ranges along the outline (S1 starts at the start/finish line). Only real boundaries are drawn.
    const sec = eng.track.sectors;
    const hasSectors = Array.isArray(sec) && sec.length === 2 && 0 < sec[0] && sec[0] < sec[1] && sec[1] < n;
    const ranges = hasSectors ? [[0, sec[0]], [sec[0], sec[1]], [sec[1], n]] : [[0, n]];
    const secPaths = ranges.map(([a, b]) => smoothSegment(pts, a, b));
    const blur = (stroke * 0.55).toFixed(1);

    // Static layers live in their own SVG underneath, so moving cars never re-render the glow.
    bg.innerHTML =
      `<defs><filter id="trkGlow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${blur}"/></filter>` +
      `<filter id="trkHalo" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="${(stroke * 2.2).toFixed(1)}"/></filter>` +
      `<pattern id="trkChequer" width="2" height="2" patternUnits="userSpaceOnUse"><rect width="2" height="2" fill="#fff"/><rect width="1" height="1" fill="#0b0d12"/><rect x="1" y="1" width="1" height="1" fill="#0b0d12"/></pattern></defs>` +
      `<path class="trk-halo" d="${d}" stroke-width="${(stroke * 4).toFixed(1)}" filter="url(#trkHalo)"/>` +
      `<path class="trk-edge" d="${d}" stroke-width="${(stroke * 2.75).toFixed(1)}"/>` +
      `<path class="trk-asphalt" d="${d}" stroke-width="${(stroke * 2.25).toFixed(1)}"/>` +
      secPaths.map((p, i) => `<path class="trk-sec-glow ${hasSectors ? "s" + (i + 1) : "s0"}" d="${p}" stroke-width="${(stroke * 1.1).toFixed(1)}" filter="url(#trkGlow)" pathLength="1"/>`).join("") +
      secPaths.map((p, i) => `<path class="trk-sec ${hasSectors ? "s" + (i + 1) : "s0"}" d="${p}" stroke-width="${(stroke * 0.55).toFixed(1)}" pathLength="1"/>`).join("") +
      `<path class="trk-flow" d="${d}" stroke-width="${(stroke * 0.2).toFixed(1)}" pathLength="100"/>`;

    // Sector boundary ticks
    if (hasSectors) {
      for (const k of sec) {
        const f = trackFrame(pts, k, centre), [x, y] = pts[k], h = stroke * 1.25;
        bg.insertAdjacentHTML("beforeend", `<line class="trk-tick" x1="${x + f.nx * h}" y1="${y + f.ny * h}" x2="${x - f.nx * h}" y2="${y - f.ny * h}" stroke-width="${(stroke * 0.22).toFixed(1)}"/>`);
      }
    }
    // Chequered start/finish line across the track, and a direction chevron just after it.
    const f0 = trackFrame(pts, 0, centre), [sx, sy] = pts[0];
    const across = stroke * 2.6, depth = stroke * 0.8, cell = depth / 2;
    bg.insertAdjacentHTML("beforeend",
      `<g class="trk-sf" transform="translate(${sx.toFixed(1)},${sy.toFixed(1)}) rotate(${f0.angle.toFixed(1)})">` +
      `<rect x="${-depth / 2}" y="${-across / 2}" width="${depth}" height="${across}" fill="url(#trkChequer)" transform="scale(1)" style="--cell:${cell}"/>` +
      `</g>`);
    const sfRect = bg.querySelector(".trk-sf rect");
    sfRect.setAttribute("fill", "none");
    const cols = 2, rows = Math.max(4, Math.round(across / cell));
    let cells = "";
    for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) {
      cells += `<rect x="${(-depth / 2 + c * cell).toFixed(2)}" y="${(-across / 2 + r * (across / rows)).toFixed(2)}" width="${cell.toFixed(2)}" height="${(across / rows).toFixed(2)}" class="${(c + r) % 2 ? "ck-d" : "ck-l"}"/>`;
    }
    bg.querySelector(".trk-sf").insertAdjacentHTML("beforeend", cells);
    const ci = Math.max(3, Math.round(n * 0.035)), fc = trackFrame(pts, ci, centre), [cx, cy] = pts[ci], a = stroke * 0.55;
    bg.insertAdjacentHTML("beforeend",
      `<path class="trk-dir" transform="translate(${cx.toFixed(1)},${cy.toFixed(1)}) rotate(${fc.angle.toFixed(1)})" d="M${-a},${-a} L${a * 0.4},0 L${-a},${a}" stroke-width="${(stroke * 0.28).toFixed(1)}"/>`);

    // Labels (S1/S2/S3 and START) keep the same on-screen size at any zoom, like the cars.
    const r = span / 75;
    const labels = [];
    const addLabel = (i, text, cls, dist) => {
      const f = trackFrame(pts, i, centre), [x, y] = pts[i];
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", "trk-label " + cls);
      const w = r * (text.length * 0.98 + 1.8), h = r * 2.1;
      g.innerHTML = `<rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" rx="${h / 2}"/><text y="${r * 0.62}" font-size="${r * 1.5}" text-anchor="middle">${text}</text>`;
      labels.push({ g, x: x + f.nx * stroke * dist, y: y + f.ny * stroke * dist });
      svg.appendChild(g);
    };
    if (hasSectors) ranges.forEach(([a0, b0], i) => addLabel(Math.round((a0 + b0) / 2) % n, "SECTOR " + (i + 1), "s" + (i + 1), 3.8));
    addLabel(0, "START", "sf", -3.6);   // beside the chequered line, on the infield side (clear of the cars)

    const cars = new Map();
    for (const drv of eng.drivers) {
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", "car");
      g.innerHTML =
        `<circle class="pulse" r="${r * 1.4}" stroke-width="${r * 0.35}" style="--pc:#${drv.color}"/>` +
        `<circle class="ring" r="${r * 1.7}" stroke-width="${r * 0.3}"/>` +
        `<circle class="dot" r="${r}" fill="#${drv.color}" stroke-width="${r * 0.25}"/>` +
        `<path class="out" d="M${-r * 0.6},${-r * 0.6}L${r * 0.6},${r * 0.6}M${r * 0.6},${-r * 0.6}L${-r * 0.6},${r * 0.6}" stroke-width="${r * 0.35}"/>` +
        `<text x="${r * 1.5}" y="${r * 0.55}" font-size="${r * 1.7}" stroke-width="${r * 0.35}">${esc(drv.code)}</text>`;
      g.addEventListener("click", (e) => { if (!state.dragMoved) setFocus(drv.num); e.stopPropagation(); });
      svg.appendChild(g);
      cars.set(drv.num, g);
    }

    // Legend: circuit + sector colours
    const sess = (state.bundle && state.bundle.session) || {};
    $("mapLegend").innerHTML = `<b>${esc(sess.circuit || sess.location || "")}</b>` +
      (hasSectors ? ["S1", "S2", "S3"].map((t, i) => `<span class="lg s${i + 1}"><i></i>${t}</span>`).join("") : "") +
      `<span class="lg sf"><i></i>Start / finish</span>`;
    $("mapLegend").hidden = false;

    state.map = { cars, project, W, H, pos: new Map(), labels };
    if (!keepView) Object.assign(state.mapView, { k: 1, cx: W / 2, cy: H / 2 });
    applyMapView();
    // one-time draw-in of the sectors (skipped if the user prefers reduced motion)
    bg.classList.remove("drawn");
    void bg.getBoundingClientRect();
    bg.classList.add("drawn");
  }

  function applyMapView() {
    if (!state.map) return;
    const { W, H } = state.map, v = state.mapView;
    const w = W / v.k, h = H / v.k;
    const vb = `${(v.cx - w / 2).toFixed(1)} ${(v.cy - h / 2).toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}`;
    $("trackSvg").setAttribute("viewBox", vb);
    $("trackBg").setAttribute("viewBox", vb);
    const sc = (1 / v.k).toFixed(3);
    for (const l of state.map.labels || []) l.g.setAttribute("transform", `translate(${l.x.toFixed(1)},${l.y.toFixed(1)}) scale(${sc})`);
  }

  function zoomMap(factor, around) {
    if (!state.map) return;
    const v = state.mapView;
    const k = Math.max(0.8, Math.min(14, v.k * factor));
    if (around && !v.follow) {
      v.cx = around.x - (around.x - v.cx) * (v.k / k);
      v.cy = around.y - (around.y - v.cy) * (v.k / k);
    }
    v.k = k;
    applyMapView();
    if (state.lastState) renderMapCars(state.lastState);
  }

  function svgPoint(evt) {
    const svg = $("trackSvg"), m = svg.getScreenCTM();
    if (!m) return null;
    const p = svg.createSVGPoint();
    p.x = evt.clientX; p.y = evt.clientY;
    return p.matrixTransform(m.inverse());
  }

  function setMapFollow(on) {
    state.mapView.follow = on;
    $("followBtn").setAttribute("aria-pressed", String(on));
    if (on && state.mapView.k < 2.5) state.mapView.k = 3;
    if (state.lastState) renderMapCars(state.lastState);
  }

  function renderMapCars(s) {
    if (!state.map) return;
    const { cars, project } = state.map;
    const v = state.mapView;
    const scale = (1 / v.k).toFixed(3); // cars keep the same on-screen size at any zoom
    const rowBy = new Map(s.rows.map((r) => [r.num, r]));
    const quali = state.engine.isRace ? null : true;
    for (const c of state.engine.carPositions(state.t)) {
      const g = cars.get(c.num);
      if (!g) continue;
      const [x, y] = project(c.x, c.y);
      state.map.pos.set(c.num, [x, y]);
      g.setAttribute("transform", `translate(${x.toFixed(1)},${y.toFixed(1)}) scale(${scale})`);
      const r = rowBy.get(c.num);
      const parked = quali ? !state.engine.onTrack(c.num, state.t) : false;
      g.classList.toggle("sel", c.num === state.focus);
      g.classList.toggle("retired", !!(r && r.retired));
      g.classList.toggle("dim", !!(r && (r.retired || r.inPit)) || c.stale || parked);
      const until = state.pulses.get(c.num);
      g.classList.toggle("pulsing", !!until && until > performance.now());
    }
    const fl = state.engine.isRace ? state.engine.fastestLapAt(state.t) : null;
    const box = $("mapFastest");
    box.hidden = !fl;
    if (fl) {
      const d = state.engine.drivers.find((x) => x.num === fl.num) || {};
      const html = `<span class="fl-t">⏱ Fastest lap</span><span class="fl-d" style="--c:#${esc(d.color || "a855f7")}">${esc(fl.code || "")}</span>` +
        `<b>${fmtLap(fl.time)}</b><span class="fl-l">lap ${fl.lap}</span>`;
      if (box.dataset.k !== `${fl.num}-${fl.lap}`) { box.innerHTML = html; box.dataset.k = `${fl.num}-${fl.lap}`; box.classList.remove("new"); void box.offsetWidth; box.classList.add("new"); }
    }
    if (v.follow && state.map.pos.has(state.focus)) {
      const [x, y] = state.map.pos.get(state.focus);
      v.cx = x; v.cy = y;
      applyMapView();
    }
    const sel = cars.get(state.focus);
    if (sel && sel !== $("trackSvg").lastChild) $("trackSvg").appendChild(sel);
    const w = state.engine.weatherAt(state.t);
    $("compass").hidden = !w || w.windDir == null;
    if (w && w.windDir != null) {
      // Meteorological convention: the direction the wind blows FROM. The arrow points where it blows TO.
      $("compass").innerHTML = `<svg viewBox="-30 -30 60 60" width="64" height="64"><circle r="26" class="c-ring"/>` +
        `<text y="-16" text-anchor="middle" class="c-n">N</text>` +
        `<g transform="rotate(${(w.windDir + 180) % 360})"><path d="M0,-17 L6,4 L0,0 L-6,4 Z" class="c-arrow"/></g></svg>` +
        `<div><b>${w.wind.toFixed(1)} m/s</b> from ${compassPoint(w.windDir)}${w.rain ? " · 🌧" : ""}<small>compass (track map isn't north-up)</small></div>`;
    }
    $("trackSvg").dataset.status = s.track.status;
    $("trackBg").dataset.status = s.track.status;
  }

  function renderMapList(sv) {
    $("mapList").innerHTML = sv.rows.map((r, i) => {
      let g;
      if (sv.kind === "race") g = r.retired ? "OUT" : r.inPit ? "PIT" : i === 0 ? "LEADER" : fmtGap(r.interval, false);
      else if (sv.kind === "quali") g = r.out ? "OUT" : r.gap == null ? "—" : r.gap === 0 ? fmtLap(r.q[sv.q.segment - 1]) : "+" + r.gap.toFixed(3);
      else g = r.best == null ? "—" : r.gap === 0 ? fmtLap(r.best) : "+" + r.gap.toFixed(3);
      return `<li data-num="${r.num}" class="${r.num === state.focus ? "sel" : ""} ${r.retired || r.out ? "out" : ""}" style="--team:#${r.color}">` +
        `<span class="p">${r.position}</span><span class="drvcell">${badge(r.team, r.color)}<b>${esc(r.code)}</b></span>` +
        `<span class="g">${g}</span></li>`;
    }).join("");
  }

  // ---------- driver focus ----------
  function renderDriver(s, sv) {
    const eng = state.engine;
    const rows = sv.rows;
    const idx = rows.findIndex((r) => r.num === state.focus);
    if (idx < 0) return;
    const r = rows[idx], ahead = rows[idx - 1], behind = rows[idx + 1];
    $("fFace").innerHTML = face(r.code, "xl", r.color);
    $("fPos").textContent = r.retired ? "OUT" : "P" + r.position;
    $("fPos").style.color = "#" + r.color;
    if (sv.kind === "race") {
      $("fPosChange").textContent = r.gridPos ? `Started P${r.gridPos} · ${r.posChange >= 0 ? "+" : ""}${r.posChange}` : "";
      $("fAhead").textContent = ahead && !r.retired ? fmtGap(r.interval, false) : "—";
      $("fAheadWho").textContent = r.retired ? "Retired" : ahead ? `to ${ahead.code}` : "Leading the race";
      $("fBehind").textContent = behind && !behind.retired ? fmtGap(behind.interval, false) : "—";
      $("fBehindWho").textContent = behind && !behind.retired ? `from ${behind.code}` : "Last running car";
    } else {
      const bestOf = (x) => (sv.kind === "quali" ? (x.out ? x.q[x.out - 1] : x.q[sv.q.segment - 1]) : x.best);
      const mine = bestOf(r);
      $("fPosChange").textContent = sv.kind === "quali" ? (r.out ? `Knocked out in ${sv.q.prefix}${r.out}` : r.danger ? "In the drop zone" : "Through so far") : `${r.laps} laps`;
      const d = (x) => (x && mine != null && bestOf(x) != null ? Math.abs(mine - bestOf(x)).toFixed(3) + "s" : "—");
      $("fAhead").textContent = ahead ? d(ahead) : "—";
      $("fAheadWho").textContent = ahead ? `to ${ahead.code}` : "Fastest";
      $("fBehind").textContent = behind ? d(behind) : "—";
      $("fBehindWho").textContent = behind ? `over ${behind.code}` : "Slowest";
    }
    $("fLast").textContent = fmtLap(r.lastLap);
    $("fBest").innerHTML = `Best ${fmtLap(r.best)}` + (s.fastest && s.fastest.num === r.num ? ' <span class="purple">· fastest lap</span>' : "");
    const c = COMPOUND[r.compound];
    const tyreInk = c && /^#?f{3,6}$/i.test(String(c[1]).replace("#", "")) && document.documentElement.dataset.theme !== "dark" ? "var(--text)" : c ? c[1] : "inherit";
    $("fTyre").innerHTML = r.compound ? `<span style="color:${tyreInk}">${esc(r.compound)}</span>` : "—";
    $("fPits").textContent = `${r.tyreAge ?? 0} laps old` + (sv.kind === "race" ? ` · ${r.pitCount} stop${r.pitCount === 1 ? "" : "s"}` : "");
    $("favBtn").textContent = state.favorite === r.num ? "★ Favorite" : "☆ Favorite";
    renderMate(r, rows, sv);
    renderH2H(r, rows, sv, s);
    renderLapChart(eng.lapHistory(r.num, s.t), r.color);
    renderStints(eng.stintsFor(r.num), r.lap, s.totalLaps);
  }

  function renderMate(r, rows, sv) {
    const mate = rows.find((x) => x.team === r.team && x.num !== r.num);
    $("mateCard").hidden = !mate;
    if (!mate) return;
    const better = (a, b, lowWins = true) => (a == null || b == null ? [false, false] : lowWins ? [a < b, b < a] : [a > b, b > a]);
    const line = (label, a, b, fmt, lowWins = true) => {
      const [wa, wb] = better(a, b, lowWins);
      return `<div class="v ${wa ? "win" : ""}">${a == null ? "—" : fmt(a)}</div><div class="k">${label}</div><div class="v right ${wb ? "win" : ""}">${b == null ? "—" : fmt(b)}</div>`;
    };
    let gapLine = "";
    if (sv.kind === "race" && typeof r.gap === "number" && typeof mate.gap === "number" && !r.retired && !mate.retired) {
      const d = Math.abs((r.position === 1 ? 0 : r.gap) - (mate.position === 1 ? 0 : mate.gap));
      gapLine = `<div></div><div class="k">GAP BETWEEN THEM · ${d.toFixed(3)}s</div><div></div>`;
    }
    const side = (x, right) => `<div class="side ${right ? "right" : ""}">${right ? "" : face(x.code, "md", x.color) + badge(x.team, x.color)}<b>${esc(x.code)}</b>${right ? badge(x.team, x.color) + face(x.code, "md", x.color) : ""}</div>`;
    $("mateBody").innerHTML =
      side(r, false) + `<div class="k">${esc(r.team)}</div>` + side(mate, true) +
      line("POSITION", r.position, mate.position, (p) => "P" + p) + gapLine +
      line("BEST LAP", r.best, mate.best, fmtLap) +
      line("LAST LAP", r.lastLap, mate.lastLap, fmtLap) +
      (sv.kind === "race" ? line("GRID", r.gridPos, mate.gridPos, (p) => "P" + p) + line("PIT STOPS", r.pitCount, mate.pitCount, String, true) : "") +
      line("TYRE AGE", r.tyreAge, mate.tyreAge, (a) => `${a} laps`, true);
  }

  function renderH2H(r, rows, sv, s) {
    const eng = state.engine;
    // Default opponent: teammate, otherwise the car just ahead.
    if (!state.h2h || state.h2h === r.num || !rows.some((x) => x.num === state.h2h)) {
      const mate = rows.find((x) => x.team === r.team && x.num !== r.num);
      const idx = rows.findIndex((x) => x.num === r.num);
      state.h2h = (mate || rows[idx - 1] || rows[idx + 1] || {}).num;
    }
    const o = rows.find((x) => x.num === state.h2h);
    $("h2hA").innerHTML = `${face(r.code, "sm", r.color)}${badge(r.team, r.color)} <b>${esc(r.code)}</b>`;
    const oo = rows.find((x) => x.num === state.h2h);
    $("h2hB").innerHTML = oo ? face(oo.code, "sm", oo.color) : "";
    const sel = $("h2hSelect");
    const opts = rows.filter((x) => x.num !== r.num).map((x) => `<option value="${x.num}" ${x.num === state.h2h ? "selected" : ""}>${esc(x.code)} · ${esc(x.team)}</option>`).join("");
    if (sel.dataset.sig !== r.num + ":" + state.h2h) { sel.innerHTML = opts; sel.dataset.sig = r.num + ":" + state.h2h; }
    const body = $("h2hBody");
    if (!o) { body.innerHTML = ""; return; }
    if (sv.kind !== "race") {
      const bestOf = (x) => (sv.kind === "quali" ? [...x.q].reverse().find((v) => v != null) : x.best);
      const ba = bestOf(r), bb = bestOf(o);
      body.innerHTML = `<div class="h2h-sum">${ba != null && bb != null ? `<b>${esc(ba < bb ? r.code : o.code)}</b> is ${Math.abs(ba - bb).toFixed(3)} s faster on best lap ` +
        `(${fmtLap(ba)} vs ${fmtLap(bb)})` : "Waiting for lap times from both."} · laps run: ${r.laps} vs ${o.laps}</div>`;
      return;
    }
    const h = eng.headToHead(r.num, o.num, s.t);
    if (h.gap.length < 2) { body.innerHTML = '<div class="sub">Waiting for laps from both drivers…</div>'; return; }
    const last = h.gap[h.gap.length - 1][1];
    body.innerHTML = `<div class="h2h-sum"><span><b>${esc(last <= 0 ? r.code : o.code)}</b> ahead by ${Math.abs(last).toFixed(3)} s after lap ${h.gap[h.gap.length - 1][0]}</span>` +
      `<span>Typical clean lap: <b>${h.medianDelta == null ? "–" : esc(h.medianDelta < 0 ? r.code : o.code) + " " + Math.abs(h.medianDelta).toFixed(3) + " s/lap quicker"}</b></span>` +
      `<span>Faster on ${h.aFaster} of ${h.aFaster + h.bFaster} comparable laps: <b>${esc(r.code)}</b> ${h.aFaster} – ${h.bFaster} <b>${esc(o.code)}</b></span></div>` +
      `<div class="h2h-charts"><div><div class="hint">Gap after each lap (above the line = ${esc(r.code)} ahead)</div><svg id="h2hGap" class="chart-svg small"></svg></div>` +
      `<div><div class="hint">Lap-time difference on clean laps (bars up = ${esc(r.code)} quicker)</div><svg id="h2hDelta" class="chart-svg small"></svg></div></div>`;
    const ticks = (n) => Array.from({ length: Math.floor(n / 5) + 1 }, (_, i) => ({ x: i * 5, label: "L" + i * 5 })).filter((t) => t.x > 0);
    const maxLap = h.gap[h.gap.length - 1][0];
    const periodBands = eng.periods.filter((p) => p.type !== "RED" && p.start <= s.t).map((p) => ({ from: p.startLap - 1, to: p.endLap, fill: p.type === "SC" ? "rgba(255,210,31,.18)" : "rgba(255,159,28,.12)", label: p.type }));
    lineChart($("h2hGap"), { height: 200, xMin: 0, xMax: Math.max(maxLap, 5), bands: periodBands, xTicks: ticks(maxLap),
      leftFmt: (v) => (v > 0 ? "+" : "") + v + "s",
      series: [{ color: "#" + r.color, width: 2.6, pts: h.gap.map(([lap, g]) => [lap, -g]) }], markers: [] });
    lineChart($("h2hDelta"), { height: 200, xMin: 0, xMax: Math.max(maxLap, 5), xTicks: ticks(maxLap), leftFmt: (v) => (v > 0 ? "+" : "") + v + "s",
      series: [{ bars: true, color: "#" + r.color, pts: h.delta.map(([lap, d]) => [lap, Math.max(-2, Math.min(2, -d)), -d >= 0 ? "#" + r.color : "#" + o.color]) }] });
  }

  function renderLapChart(history, color) {
    const svg = $("lapChart");
    const W = 800, H = 220, P = { l: 72, r: 10, t: 10, b: 22 };
    const clean = history.filter((h) => !h[2] && h[0] > 1);
    if (clean.length < 2) { svg.innerHTML = `<text x="400" y="110" text-anchor="middle" class="axis">Not enough laps yet</text>`; return; }
    const best = Math.min(...clean.map((h) => h[1]));
    const pts = clean.filter((h) => h[1] <= best * 1.07);
    if (pts.length < 2) { svg.innerHTML = `<text x="400" y="110" text-anchor="middle" class="axis">Not enough laps yet</text>`; return; }
    const ys = pts.map((p) => p[1]);
    const yMin = Math.min(...ys) - 0.2, yMax = Math.max(...ys) + 0.2;
    const xMin = pts[0][0], xMax = Math.max(pts[pts.length - 1][0], xMin + 1);
    const x = (lap) => P.l + ((lap - xMin) / (xMax - xMin)) * (W - P.l - P.r);
    const y = (v) => P.t + ((v - yMin) / (yMax - yMin || 1)) * (H - P.t - P.b);
    let g = "";
    for (let i = 0; i <= 4; i++) {
      const v = yMin + ((yMax - yMin) * i) / 4;
      g += `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${P.l - 6}" y="${y(v) + 4}" text-anchor="end">${fmtLap(v)}</text>`;
    }
    const d = pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    const bestPt = pts.find((p) => p[1] === best);
    svg.innerHTML = g +
      `<path class="line" d="${d}" stroke="${lineColor(color)}"/>` +
      (bestPt ? `<circle class="pt-best" cx="${x(bestPt[0])}" cy="${y(bestPt[1])}" r="5"/>` : "") +
      `<text class="axis" x="${P.l}" y="${H - 4}">Lap ${pts[0][0]}</text><text class="axis" x="${W - P.r}" y="${H - 4}" text-anchor="end">Lap ${pts[pts.length - 1][0]}</text>`;
  }

  function renderStints(stints, curLap, total) {
    total = total || Math.max(1, ...stints.map((s) => s.to || curLap));
    $("stintBar").innerHTML = stints.filter((s) => s.from != null && s.from <= Math.max(curLap, 1)).map((s) => {
      const to = Math.min(s.to ?? curLap, Math.max(curLap, 1));
      const c = COMPOUND[s.compound];
      return `<div class="stint" style="width:${((to - s.from + 1) / total) * 100}%;background:${c ? c[1] : "#888"}" title="${esc(s.compound)} laps ${s.from}–${to}">${c ? c[0] : "?"} · L${s.from}–${to}</div>`;
    }).join("");
  }

  // ---------- analysis tab: sub-sections ----------
  function renderAnalysis(s, sv) {
    for (const b of document.querySelectorAll("#anaNav button")) b.classList.toggle("on", b.dataset.k === state.anaTab);
    for (const k of ["trace", "tyres", "weather", "overtakes", "pits"]) $("ana-" + k).hidden = k !== state.anaTab;
    if (state.anaTab === "trace") renderTrace();
    else if (state.anaTab === "weather") renderWeather(s);
    else if (state.anaTab === "tyres") renderTyres(s, sv);
    else if (state.anaTab === "overtakes") renderOvertakes(s);
    else if (state.anaTab === "pits") renderPits(s);
  }

  /** A small reusable line chart: series of {label, color, pts:[[x,y]], dash, axis:"left"|"right"}. */
  function lineChart(el, opts) {
    const W = Math.max(320, el.clientWidth || 900), H = opts.height || 300;
    const P = { l: opts.padLeft || 52, r: opts.right ? 52 : 18, t: 16, b: 28 };
    const xs = opts.series.flatMap((sr) => sr.pts.map((p) => p[0]));
    const x0 = opts.xMin ?? Math.min(...xs), x1 = opts.xMax ?? Math.max(...xs);
    const range = (axis) => {
      const ys = opts.series.filter((sr) => (sr.axis || "left") === axis).flatMap((sr) => sr.pts.map((p) => p[1])).filter((v) => v != null);
      if (!ys.length) return [0, 1];
      const lo = opts[axis + "Min"] ?? Math.min(...ys), hi = opts[axis + "Max"] ?? Math.max(...ys);
      const pad = (hi - lo || 1) * 0.08;
      return [opts[axis + "Min"] ?? lo - pad, opts[axis + "Max"] ?? hi + pad];
    };
    const [l0, l1] = range("left"), [r0, r1] = range("right");
    const X = (v) => P.l + ((v - x0) / (x1 - x0 || 1)) * (W - P.l - P.r);
    const Y = (v, axis) => {
      const [a, b] = axis === "right" ? [r0, r1] : [l0, l1];
      return P.t + ((b - v) / (b - a || 1)) * (H - P.t - P.b);
    };
    let out = "";
    for (const band of opts.bands || []) {
      out += `<rect x="${X(band.from)}" y="${P.t}" width="${Math.max(2, X(band.to) - X(band.from))}" height="${H - P.t - P.b}" fill="${band.fill}"><title>${esc(band.label || "")}</title></rect>`;
    }
    const step = (lo, hi) => { const s0 = (hi - lo) / 5; const m = Math.pow(10, Math.floor(Math.log10(s0 || 1))); return [1, 2, 5, 10].map((k) => k * m).find((k) => k >= s0) || m; };
    const ls = step(l0, l1);
    for (let v = Math.ceil(l0 / ls) * ls; v <= l1; v += ls) {
      out += `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}"/><text class="axis" x="${P.l - 8}" y="${Y(v) + 4}" text-anchor="end">${(opts.leftFmt || String)(+v.toFixed(2))}</text>`;
    }
    if (opts.right) {
      const rs = step(r0, r1);
      for (let v = Math.ceil(r0 / rs) * rs; v <= r1; v += rs) out += `<text class="axis" x="${W - P.r + 8}" y="${Y(v, "right") + 4}">${(opts.rightFmt || String)(+v.toFixed(2))}</text>`;
    }
    for (const tk of opts.xTicks || []) out += `<text class="axis" x="${X(tk.x)}" y="${H - 8}" text-anchor="middle">${esc(tk.label)}</text>`;
    for (const sr of opts.series) {
      const pts = sr.pts.filter((p) => p[1] != null);
      if (!pts.length) continue;
      if (sr.bars) {
        const w = Math.max(2, (X(x0 + 1) - X(x0)) * 0.7);
        for (const [px, py, col] of pts) out += `<rect x="${X(px) - w / 2}" y="${Math.min(Y(0, sr.axis), Y(py, sr.axis))}" width="${w}" height="${Math.abs(Y(py, sr.axis) - Y(0, sr.axis))}" fill="${col || sr.color}" rx="1.5"/>`;
        continue;
      }
      if (sr.dots) for (const [px, py] of pts) out += `<circle cx="${X(px)}" cy="${Y(py, sr.axis)}" r="${sr.r || 2.5}" fill="${sr.color}" opacity="${sr.opacity ?? 0.75}"/>`;
      else out += `<path d="${pts.map(([px, py], i) => `${i ? "L" : "M"}${X(px).toFixed(1)},${Y(py, sr.axis).toFixed(1)}`).join("")}" fill="none" stroke="${sr.color}" stroke-width="${sr.width || 2.2}" ${sr.dash ? 'stroke-dasharray="5 4"' : ""} stroke-linejoin="round"/>`;
    }
    for (const m of opts.markers || []) out += `<line x1="${X(m.x)}" x2="${X(m.x)}" y1="${P.t}" y2="${H - P.b}" stroke="${m.color || "var(--accent)"}" stroke-dasharray="3 3"/>` +
      (m.label ? `<text class="axis" x="${X(m.x) + 4}" y="${P.t + 12}">${esc(m.label)}</text>` : "");
    el.setAttribute("viewBox", `0 0 ${W} ${H}`);
    el.innerHTML = out;
    return { X, Y };
  }

  // ---------- analysis: weather ----------
  function renderWeather(s) {
    const eng = state.engine, box = $("ana-weather");
    if (!eng.hasWeather) { box.innerHTML = '<div class="view-msg">No weather data in this session file.</div>'; return; }
    const rows = eng.weatherSeries(s.t);
    const zero = eng.isRace ? eng.raceStartT : eng.sessionStartT;
    const sum = eng.weatherSummary();
    const now = eng.weatherAt(s.t);
    const first = rows.find((r) => r.t >= zero) || rows[0];
    const card = (k, v, sub = "") => `<div class="card"><div class="card-label">${k}</div><div class="mid">${v}</div><div class="sub">${sub}</div></div>`;
    const dT = now && first && now.track != null && first.track != null ? now.track - first.track : null;
    let html = `<div class="wx-cards">` +
      card("CONDITIONS", now ? (now.rain ? "🌧 Wet" : "☀️ Dry") : "—", sum && sum.wet ? `${sum.wetMinutes} min of rain this session` : "No rain this session") +
      card("TRACK", now && now.track != null ? now.track.toFixed(1) + "°C" : "—", dT != null ? `${dT >= 0 ? "+" : ""}${dT.toFixed(1)}° since the start` : "") +
      card("AIR", now && now.air != null ? now.air.toFixed(1) + "°C" : "—", sum ? `avg ${sum.airAvg.toFixed(1)}°` : "") +
      card("HUMIDITY", now && now.humidity != null ? Math.round(now.humidity) + "%" : "—", now && now.pressure ? `${now.pressure.toFixed(0)} hPa` : "") +
      card("WIND", now && now.wind != null ? now.wind.toFixed(1) + " m/s" : "—", now && now.windDir != null ? `from the ${compassPoint(now.windDir)} (${Math.round(now.windDir)}°)` : "") +
      `</div><div class="chart-card"><div class="card-label">TEMPERATURE &amp; HUMIDITY <span class="hint">blue = rain · humidity on the right axis</span></div>` +
      `<svg id="wxChart" class="chart-svg"></svg><div class="chart-legend"><span style="--c:#ff7a1a">Track °C</span><span style="--c:#2d8cff">Air °C</span><span style="--c:#8a93a8" class="dash">Humidity %</span></div></div>`;
    box.innerHTML = html;
    // rain bands
    const bands = [];
    let start = null;
    rows.forEach((r, i) => {
      if (r.rain && start == null) start = r.t;
      if ((!r.rain || i === rows.length - 1) && start != null) { bands.push({ from: start - zero, to: (r.rain ? r.t : r.t) - zero, fill: "rgba(45,140,255,.16)", label: "Rain" }); start = null; }
    });
    const ticks = [];
    if (eng.isRace) eng.lapStarts.forEach((t, lap) => { if (t != null && (lap === 1 || lap % 10 === 0)) ticks.push({ x: t - zero, label: "L" + lap }); });
    else for (let m = 0; zero + m * 60 <= eng.endT; m += 10) ticks.push({ x: m * 60, label: m + "′" });
    lineChart($("wxChart"), {
      height: 300, right: true, rightMin: 0, rightMax: 100, bands, xTicks: ticks,
      xMin: 0, xMax: Math.max(60, eng.endT - zero), leftFmt: (v) => v + "°", rightFmt: (v) => v + "%",
      markers: [{ x: s.t - zero, label: "now" }],
      series: [
        { color: "#ff7a1a", pts: rows.map((r) => [r.t - zero, r.track]) },
        { color: "#2d8cff", pts: rows.map((r) => [r.t - zero, r.air]) },
        { color: "#8a93a8", dash: true, axis: "right", width: 1.6, pts: rows.map((r) => [r.t - zero, r.humidity]) },
      ],
    });
  }

  const TYRE_COLOUR = { SOFT: "#e8202a", MEDIUM: "#e0b000", HARD: "#8f96a3", INTERMEDIATE: "#28a745", WET: "#2d8cff" };
  const tyreChip = (c) => `<span class="tyre-dot" style="--c:${(COMPOUND[c] || [])[1] || "#888"}">${(COMPOUND[c] || ["?"])[0]}</span>`;

  // ---------- analysis: tyres & strategy ----------
  function renderTyres(s, sv) {
    const eng = state.engine, box = $("ana-tyres");
    const model = eng.tyreModel(s.t);
    const comps = Object.entries(model.compounds).sort((a, b) => a[1].base - b[1].base);
    if (!comps.length) {
      box.innerHTML = `<div class="view-msg">Not enough clean laps yet to model tyre wear (${model.laps} so far; it needs a few laps per compound).</div>`;
      return;
    }
    const fastest = Math.min(...comps.map(([, c]) => c.base + c.deg));
    const rowsHtml = comps.map(([k, c]) => `<tr><td>${tyreChip(k)} ${esc(k[0] + k.slice(1).toLowerCase())}</td>` +
      `<td class="n"><b>${c.deg.toFixed(3)}</b> s/lap</td><td class="n">${c.base + c.deg - fastest < 0.0005 ? "fastest" : "+" + (c.base + c.deg - fastest).toFixed(2) + " s"}</td>` +
      `<td class="n">${(c.deg * 10).toFixed(2)} s</td><td class="n">${c.laps}</td><td class="n">${c.stints}</td></tr>`).join("");
    const loss = eng.pitLoss(s.t);
    let html = `<div class="tyre-grid"><div class="chart-card"><div class="card-label">TYRE DEGRADATION MODEL <span class="hint">${model.laps} clean laps · fuel-corrected (${model.fuel} s/lap) · driver pace removed</span></div>` +
      `<table class="champ-table tyre-table"><thead><tr><th>COMPOUND</th><th>WEAR</th><th>PACE (FRESH)</th><th>LOST OVER 10 LAPS</th><th>LAPS</th><th>STINTS</th></tr></thead><tbody>${rowsHtml}</tbody></table>` +
      `<svg id="tyreChart" class="chart-svg"></svg><div class="chart-legend">${comps.map(([k]) => `<span class="dot" style="--c:${TYRE_COLOUR[k] || "#888"}">${esc(k)}</span>`).join("")}<span>dots = laps · lines = model</span></div></div>`;

    if (eng.isRace) {
      const r = sv.rows.find((x) => x.num === state.focus) || sv.rows[0];
      const pw = eng.pitWindow(r.num, s.t);
      const uc = eng.undercut(r.num, s.t) || [];
      html += `<div class="strategy"><div class="card"><div class="card-label">PIT WINDOW · <select id="pwDriver">${sv.rows.filter((x) => !x.retired).map((x) =>
        `<option value="${x.num}" ${x.num === r.num ? "selected" : ""}>${esc(x.code)}</option>`).join("")}</select></div>`;
      if (!pw) {
        html += `<div class="sub">${r.finished ? "Finished." : "Not enough information yet (needs the race distance and a tyre model)."}</div>`;
      } else if (pw.recommended) {
        const rec = pw.recommended;
        html += `<div class="pw-head">${badge(r.team, r.color)} <b>${esc(r.code)}</b> · ${tyreChip(pw.compound)} ${pw.tyreAge} laps old · lap ${pw.lap}/${eng.session.total_laps}</div>` +
          `<div class="pw-rec">Pit on <b>lap ${rec.stopLap}</b> for ${tyreChip(rec.compound)} <b>${esc(rec.compound.toLowerCase())}</b></div>` +
          `<div class="sub">Window: laps ${rec.window[0]}–${rec.window[1]} (within 1 s of the best) · ` +
          `${rec.vsNow < -0.05 ? `${(-rec.vsNow).toFixed(1)} s faster than pitting now` : "pitting now is about as good"}</div>` +
          `<div class="sub">${pw.noStopAllowed ? `Staying out to the end: ${(pw.noStop - rec.time) >= 0 ? "+" : ""}${(pw.noStop - rec.time).toFixed(1)} s` : "Must still use a second dry compound, so it has to stop."} · pit stop costs ${pw.pitLoss.toFixed(1)} s</div>` +
          `<table class="champ-table pw-table"><thead><tr><th>ONTO</th><th>BEST LAP</th><th>WINDOW</th><th>VS BEST</th></tr></thead><tbody>` +
          pw.options.map((o) => `<tr class="${o.satisfiesRule ? "" : "notin"}"><td>${tyreChip(o.compound)} ${esc(o.compound.toLowerCase())}</td><td class="n">${o.stopLap}</td>` +
            `<td class="n">${o.window[0]}–${o.window[1]}</td><td class="n">${o.time - pw.options[0].time < 0.05 ? "best" : "+" + (o.time - pw.options[0].time).toFixed(1) + " s"}</td></tr>`).join("") +
          `</tbody></table>`;
      } else {
        html += `<div class="pw-head">${badge(r.team, r.color)} <b>${esc(r.code)}</b> · ${tyreChip(pw.compound)} ${pw.tyreAge} laps old</div><div class="pw-rec">Stay out to the end</div>` +
          `<div class="sub">No stop is faster than any pit strategy from here (pit stop costs ${pw.pitLoss.toFixed(1)} s).</div>`;
      }
      html += `</div><div class="card"><div class="card-label">UNDERCUT WATCH</div>` +
        (uc.length ? uc.map((u) => `<div class="uc ${u.live ? (u.rel === "behind" ? "threat" : "chance") : ""}">` +
          `<b>${u.live ? (u.rel === "behind" ? "Undercut threat from" : "Undercut chance on") : (u.rel === "behind" ? "Car behind:" : "Car ahead:")} ${esc(u.code)}</b> · ${u.gap.toFixed(3)} s ${u.rel}` +
          `<div class="sub">Fresh tyres would be ~${u.gain.toFixed(2)} s/lap quicker than the worn ones · ${u.live ? (u.rel === "behind" ? "an undercut would likely work" : "pitting first could get ahead") : "gap too big for an undercut"}</div></div>`).join("")
          : '<div class="sub">No close cars right now.</div>') +
        `<div class="sub fine">Pit loss measured from ${loss.measured} stops in this race (in-lap + out-lap vs normal laps).</div></div></div>`;
    }
    html += `</div><p class="method">How it works: every clean lap (no pit in/out, no SC/VSC/red flag, no deleted or slow laps, not lap 1) is fuel-corrected, ` +
      `each driver's own pace is removed, and a least-squares line per compound gives the wear rate. The pit window tries every stop lap and picks the fastest total time to the finish.</p>`;
    box.innerHTML = html;
    const chart = $("tyreChart");
    const series = [];
    for (const [k, c] of comps) {
      const pts = model.points.filter((p) => p.compound === k);
      series.push({ dots: true, r: 2.4, opacity: 0.45, color: TYRE_COLOUR[k] || "#888", pts: pts.map((p) => [p.age, p.adjusted]) });
      series.push({ color: TYRE_COLOUR[k] || "#888", width: 3, pts: [[1, c.base + c.deg], [c.maxAge, c.base + c.deg * c.maxAge]] });
    }
    const maxAge = Math.max(...comps.map(([, c]) => c.maxAge));
    const ys = model.points.map((p) => p.adjusted).sort((a, b) => a - b);
    lineChart(chart, { height: 280, padLeft: 74, series, xMin: 0, xMax: maxAge + 1, leftMin: ys[Math.floor(ys.length * 0.02)] - 0.3, leftMax: ys[Math.floor(ys.length * 0.98)] + 0.3,
      leftFmt: (v) => fmtLap(v).replace(/^0:/, ""), xTicks: Array.from({ length: Math.floor(maxAge / 5) + 1 }, (_, i) => ({ x: i * 5, label: `${i * 5} laps` })) });
  }
  // ---------- analysis: overtakes ----------
  function renderOvertakes(s) {
    const eng = state.engine, box = $("ana-overtakes");
    if (!eng.isRace) { box.innerHTML = '<div class="view-msg">Overtakes are counted in races and sprints.</div>'; return; }
    const list = eng.overtakes(s.t);
    const made = new Map(), lost = new Map();
    for (const o of list) { made.set(o.by, (made.get(o.by) || 0) + 1); lost.set(o.passed, (lost.get(o.passed) || 0) + 1); }
    const drv = (num) => eng.drivers.find((d) => d.num === num) || { code: "?", team: "", color: "888888" };
    const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([n, c]) => `<span class="chip">${badge(drv(n).team, drv(n).color)} <b>${esc(drv(n).code)}</b> ${c}</span>`).join("") || '<span class="sub">none yet</span>';
    box.innerHTML = `<div class="ot-head"><div class="card"><div class="card-label">ON-TRACK PASSES</div><div class="big">${list.length}</div>` +
      `<div class="sub">so far · lap 1, pit stops and red-flag laps excluded</div></div>` +
      `<div class="card"><div class="card-label">MOST OVERTAKES MADE</div><div class="chips">${top(made)}</div></div>` +
      `<div class="card"><div class="card-label">MOST TIMES PASSED</div><div class="chips">${top(lost)}</div></div></div>` +
      (list.length ? `<ul class="ot-list">${[...list].reverse().map((o) => {
        const a = drv(o.by), b = drv(o.passed);
        return `<li><span class="lap">LAP ${o.lap}</span><span>${badge(a.team, a.color)} <b>${esc(a.code)}</b> passes ${badge(b.team, b.color)} <b>${esc(b.code)}</b> for <b>P${o.position}</b></span>` +
          `<button class="btn ghost" data-replay="${o.lapStart}" data-num="${o.by}">▶ Replay</button></li>`;
      }).join("")}</ul>` : '<div class="view-msg">No on-track passes yet.</div>');
  }
  // ---------- analysis: pit stops ----------
  function pitTable(rows, withRace) {
    const max = Math.max(...rows.map((r) => r.duration));
    return `<table class="champ-table pit-table"><thead><tr><th>#</th><th>DRIVER</th>${withRace ? "<th>RACE</th>" : ""}<th>LAP</th><th>PIT LANE</th></tr></thead><tbody>` +
      rows.map((r, i) => `<tr style="--team:#${r.color || "444444"}"><td class="p">${i + 1}</td><td>${badge(r.team, r.color)} <b>${esc(r.code)}</b></td>` +
        (withRace ? `<td>${esc((r.race || "").replace(/ Grand Prix$/, " GP"))}</td>` : "") +
        `<td class="lap">L${r.lap}</td><td class="n bar-cell" style="--c:#${r.color || "888888"}"><i style="width:${(r.duration / max) * 100}%"></i><b>${r.duration.toFixed(2)} s</b></td></tr>`).join("") + `</tbody></table>`;
  }

  function teamPitTable(rows) {
    return `<table class="champ-table"><thead><tr><th>#</th><th>TEAM</th><th>STOPS</th><th>TYPICAL</th><th>BEST</th></tr></thead><tbody>` +
      rows.map((r, i) => `<tr style="--team:#${r.color || "444444"}"><td class="p">${i + 1}</td><td>${badge(r.team, r.color)} ${esc(r.team)}</td>` +
        `<td class="n">${r.stops}</td><td class="n"><b>${r.median.toFixed(2)} s</b></td><td class="n">${r.best.toFixed(2)} s</td></tr>`).join("") + `</tbody></table>`;
  }

  function renderPits(s) {
    const eng = state.engine, box = $("ana-pits");
    const drv = new Map(eng.drivers.map((d) => [d.num, d]));
    const stops = (state.bundle.pits || []).filter((p) => p[0] <= s.t && p[3] && p[3] > 10 && p[3] < 60)
      .map(([t, num, lap, dur]) => ({ t, code: drv.get(num)?.code, team: drv.get(num)?.team, color: drv.get(num)?.color, lap, duration: dur }))
      .sort((a, b) => a.duration - b.duration);
    if (!stops.length) { box.innerHTML = '<div class="view-msg">No pit stops yet.</div>'; return; }
    const teams = new Map();
    for (const st of stops) { if (!teams.has(st.team)) teams.set(st.team, []); teams.get(st.team).push(st); }
    const med = (xs) => { const a = [...xs].sort((p, q) => p - q); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    const teamRows = [...teams.entries()].map(([team, v]) => ({ team, color: v[0].color, stops: v.length, median: med(v.map((x) => x.duration)), best: Math.min(...v.map((x) => x.duration)) }))
      .sort((a, b) => a.median - b.median);
    box.innerHTML = `<p class="method">Pit-lane time: from pit entry to pit exit (OpenF1), which includes the stationary stop. Very long times (drive-throughs, red-flag waits) are left out.</p>` +
      `<div class="pit-grid"><div class="chart-card"><div class="card-label">FASTEST STOPS · THIS RACE</div>${pitTable(stops, false)}</div>` +
      `<div class="chart-card"><div class="card-label">BY TEAM · THIS RACE</div>${teamPitTable(teamRows)}</div></div>`;
  }

  // ---------- race trace ----------
  function renderTrace() {
    const eng = state.engine, svg = $("traceSvg");
    const msg = (m) => { svg.innerHTML = `<text x="500" y="230" text-anchor="middle" class="axis">${esc(m)}</text>`; $("traceLegend").innerHTML = ""; };
    if (!eng.isRace) return msg("The race trace is for races and sprints. Open a Race or Sprint session.");
    const tr = eng.raceTrace(state.t);
    if (!tr.maxLap) return msg("Waiting for the first completed lap…");
    const W = Math.max(320, svg.clientWidth || 1000), H = Math.max(260, svg.clientHeight || 460), P = { l: 58, r: 52, t: 14, b: 26 };
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const maxX = Math.max(eng.session.total_laps || 0, tr.maxLap);
    let lo = 0, hi = 0;
    for (const s of tr.series) for (const [, v] of s.points) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    hi = Math.min(hi, lo + 240); // keep the field readable; very slow cars run off the bottom
    const pad = (hi - lo) * 0.05 + 1;
    lo -= pad; hi += pad;
    const x = (lap) => P.l + (lap / maxX) * (W - P.l - P.r);
    const y = (v) => P.t + ((Math.min(v, hi) - lo) / (hi - lo)) * (H - P.t - P.b);
    let out = `<defs><clipPath id="trClip"><rect x="${P.l}" y="${P.t}" width="${W - P.l - P.r}" height="${H - P.t - P.b}"/></clipPath></defs>`;
    for (const p of tr.periods) {
      if (p.type === "RED") continue;
      out += `<rect class="${p.type === "SC" ? "sc" : "vsc"}" x="${x(Math.max(0, p.startLap - 1))}" y="${P.t}" width="${Math.max(2, x(p.endLap) - x(Math.max(0, p.startLap - 1)))}" height="${H - P.t - P.b}"/>`;
    }
    const step = hi - lo > 120 ? 30 : hi - lo > 50 ? 10 : 5;
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      out += `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${P.l - 6}" y="${y(v) + 4}" text-anchor="end">${v > 0 ? "+" : ""}${v}s</text>`;
    }
    for (let lap = 0; lap <= maxX; lap += maxX > 40 ? 10 : 5) out += `<text class="axis" x="${x(lap)}" y="${H - 6}" text-anchor="middle">L${lap}</text>`;
    const seenTeam = new Set();
    const ordered = [...tr.series].sort((a, b) => (a.num === state.focus) - (b.num === state.focus));
    const dashed = new Set();
    for (const d of eng.drivers) { if (seenTeam.has(d.team)) dashed.add(d.num); seenTeam.add(d.team); }
    out += `<g clip-path="url(#trClip)">`;
    for (const s of ordered) {
      const d = s.points.map(([lap, v], i) => `${i ? "L" : "M"}${x(lap).toFixed(1)},${y(v).toFixed(1)}`).join("");
      out += `<path class="tl ${dashed.has(s.num) ? "dash" : ""} ${s.num === state.focus ? "sel" : ""}" d="${d}" stroke="${lineColor(s.color)}"/>`;
    }
    for (const p of tr.pits) {
      const s = tr.series.find((x2) => x2.num === p.num);
      const pt = s && s.points.find((q) => q[0] === p.lap);
      if (pt) out += `<circle cx="${x(pt[0])}" cy="${y(pt[1])}" r="${p.num === state.focus ? 5 : 3}" fill="${lineColor(s.color)}" style="stroke:var(--panel)" stroke-width="1"/>`;
    }
    out += `</g>`;
    const sel = tr.series.find((s) => s.num === state.focus);
    if (sel) {
      const [lap, v] = sel.points[sel.points.length - 1];
      out += `<text x="${x(lap) + 6}" y="${y(v) + 4}" fill="${lineColor(sel.color)}" font-weight="700" font-size="13">${esc(sel.code)}</text>`;
    }
    svg.innerHTML = out;
    $("traceLegend").innerHTML = state.lastSV.rows.map((r) =>
      `<button data-num="${r.num}" class="${r.num === state.focus ? "sel" : ""}">${badge(r.team, r.color)}${esc(r.code)}</button>`).join("");
  }

  // ---------- incidents view ----------
  function rcClass(m) {
    const f = (m.flag || "").toUpperCase();
    if (m.category === "SafetyCar") return "flag-sc";
    if (f === "GREEN" || f === "CLEAR") return "flag-green";
    if (f.includes("YELLOW")) return "flag-yellow";
    if (f === "RED") return "flag-red";
    if (f === "CHEQUERED") return "flag-chequered";
    return "";
  }

  function renderIncidents(s) {
    const eng = state.engine;
    $("periodsPanel").innerHTML = eng.periods.length ? eng.periods.map((p) => {
      const laps = !eng.isRace ? fmtClock(p.start - eng.sessionStartT) : p.startLap === p.endLap ? `Lap ${p.startLap}` : `Laps ${p.startLap}–${p.endLap}`;
      const future = p.start > s.t ? " future" : "";
      const dur = p.ongoing ? '<span class="ongoing">ongoing</span>' : fmtDur(p.end - p.start);
      return `<div class="period ${p.type}${future}" data-t="${p.start}"><b>${PERIOD_NAME[p.type]}</b><span>${laps} · ${dur}</span></div>`;
    }).join("") : '<div class="empty">No safety cars, VSCs or red flags in this session.</div>';

    $("incidentList").innerHTML = eng.incidents.length ? eng.incidents.map((i) =>
      `<li class="incident${i.t > s.t ? " future" : ""}" data-t="${i.t}"><span class="ico">${INCIDENT_ICON[i.type] || "•"}</span>` +
      `<span class="lap">${eng.isRace ? "LAP " + (i.lap || "–") : fmtClock(i.t - eng.sessionStartT)}</span><span>${esc(i.message)}</span></li>`).join("")
      : '<li class="empty">No incidents reported.</li>';

    $("rcList").innerHTML = s.messages.length ? s.messages.map((m) =>
      `<li class="rc-item ${rcClass(m)}"><span class="rc-lap">${m.lap ? "LAP " + m.lap : ""}</span>` +
      `<span class="rc-time">${fmtClock(m.t - (eng.isRace ? eng.raceStartT : eng.sessionStartT))}</span><span>${esc(m.message)}</span></li>`).join("")
      : '<li class="rc-empty">No race control messages yet</li>';
  }

  // ---------- championship ----------
  function championship() {
    const eng = state.engine;
    if (eng.championship) return { data: eng.championship };
    const key = eng.session.key;
    return state.champ.get(key) || null;
  }

  async function fetchChampionship(key, refresh = false) {
    if (state.mode !== "bridge" || key == null) return;
    if (state.champ.has(key) && !refresh) return;
    if (!state.champ.has(key)) state.champ.set(key, { loading: true });
    try { state.champ.set(key, { data: await api(`/api/standings?session_key=${key}${refresh ? "&refresh=true" : ""}`) }); }
    catch (e) { if (!refresh || !state.champ.get(key).data) state.champ.set(key, { error: e.message }); }
    render(true);
  }

  // While a session is live and auto-update is on, re-check the official standings
  // every minute (they change once results are confirmed, e.g. after a penalty).
  setInterval(() => {
    if (state.champAuto && state.live && state.engine && state.engine.source !== "demo") {
      fetchChampionship(state.engine.session.key, true);
    }
  }, CHAMP_REFRESH_MS);

  function setChampAuto(on) {
    state.champAuto = on;
    state.champFrozenT = on ? null : state.t;
    store.set("champAuto", on);
    const b = $("champAutoBtn");
    b.setAttribute("aria-pressed", String(on));
    b.textContent = on ? "● Auto-update: ON" : "❚❚ Auto-update: OFF";
    render(true);
  }

  /** Toasts when the projected title lead changes hands or the title would be decided. */
  function checkChampAlerts(s, sv) {
    const eng = state.engine;
    const c = championship();
    if (!state.champAuto || !c || !c.data || sv.kind !== "race" || s.t < eng.raceStartT) return;
    const advancing = state.playing || (state.live && state.live.follow);
    const pc = PitwallEngine.projectChampionship(c.data, eng.projectedPoints(s), eng.drivers);
    const leader = pc.drivers[0];
    if (!leader) return;
    if (advancing && state.champLeader && state.champLeader !== leader.code) {
      toast("PROJECTED CHAMPIONSHIP", `${leader.code} now leads by ${fmtPts(leader.after - pc.drivers[1].after)} pts`, "green");
      beep([[784, 0.1], [988, 0.12]]);
    }
    if (advancing && pc.clinched.driver && !state.champClinched) {
      toast("TITLE DECIDED (PROJECTED)", `${leader.name} would be champion if it finished like this`, "green");
    }
    state.champLeader = leader.code;
    state.champClinched = pc.clinched.driver;
  }

  function renderChamp(s, sv) {
    const eng = state.engine, box = $("champBody");
    const c = championship();
    if (!c) { box.innerHTML = '<div class="view-msg">Championship standings come from the Jolpica API through the local bridge. Run the bridge and load a real session to see them.</div>'; return; }
    if (c.loading) { box.innerHTML = '<div class="view-msg">Loading championship standings…</div>'; return; }
    if (c.error) { box.innerHTML = `<div class="view-msg">Standings unavailable: ${esc(c.error)}</div>`; return; }
    const ch = c.data;
    if (!state.champAuto && state.champFrozenT == null) state.champFrozenT = s.t;
    if (!state.champAuto && state.champFrozenT != null) { // paused: show the snapshot taken when it was switched off
      s = eng.stateAt(state.champFrozenT);
      sv = sessionView(s);
    }
    const projected = sv.kind === "race" ? eng.projectedPoints(s) : null;
    const live = !!projected && s.t >= eng.raceStartT;
    const fetched = ch.fetched_at ? new Date(ch.fetched_at).toLocaleTimeString() : null;
    $("champStamp").textContent = (live ? (state.champAuto ? `Projection following the session · lap ${lapOf(s)}` : `Projection paused at lap ${s.lap}`) : "Official standings")
      + (fetched ? ` · official standings checked ${fetched}` : "") + (state.live && state.champAuto && ch.source !== "demo" ? " · re-checked every minute" : "");
    $("champAutoBtn").classList.toggle("live", !!(state.live && state.champAuto));
    const pc = PitwallEngine.projectChampionship(ch, live ? projected : null, eng.drivers);
    const rem = ch.remaining;
    const remText = `${rem.races} Grand${rem.races === 1 ? "" : "s"} Prix${rem.sprints ? ` + ${rem.sprints} sprint${rem.sprints === 1 ? "" : "s"}` : ""} still to come after this session · up to ${pc.maxRemaining.driver} pts per driver, ${pc.maxRemaining.constructor} per team`;
    const what = live ? `<b>Projected</b>: standings if the ${esc(eng.isSprint ? "sprint" : "race")} finished in the current order (lap ${lapOf(s)}).`
      : `Standings going into ${esc(ch.race_name || "this event")} (round ${ch.round} of ${ch.rounds_total}).`;
    const src = ch.source === "demo" ? " · <b>fictional demo championship</b>" : " · source: Jolpica-F1";
    let html = (!state.champAuto && live) ? `<div class="champ-paused">Auto-update is off: this is a snapshot from lap ${s.lap}. Turn it back on to follow the session.</div>` : "";
    html += `<p class="champ-note">${what} ${remText}${src}${ch.sprint_included ? " · includes this weekend's sprint" : ""}</p>`;

    // Decided already (before this session) vs. would be decided if it finished like this.
    // Before this session the points of this race (or sprint) were still up for grabs too.
    const remBefore = { ...ch.remaining };
    if (eng.isRace) { if (eng.isSprint) remBefore.sprints += 1; else remBefore.races += 1; }
    const before = PitwallEngine.projectChampionship({ ...ch, remaining: remBefore }, null, eng.drivers);
    const yr = ch.year || "";
    const banner = (list, beforeList, decidedBefore, decidedNow, what) => {
      if (decidedBefore) return `<div class="clinch">🏆 <b>${esc(beforeList[0].name)}</b> ${what === "Drivers" ? "is" : "are"} the ${yr} ${what === "Drivers" ? "World Champion" : "Constructors' Champions"} · the title was decided before this session.</div>`;
      if (live && decidedNow) return `<div class="clinch">🏆 <b>${esc(list[0].name)}</b> would clinch the ${what}' Championship if it finished like this.</div>`;
      return "";
    };
    html += banner(pc.drivers, before.drivers, before.clinched.driver, pc.clinched.driver, "Drivers");
    html += banner(pc.constructors, before.constructors, before.clinched.constructor, pc.clinched.constructor, "Constructors");
    const decided = pc.clinched.driver;
    const rivals = decided ? pc.drivers.slice(0, 4) : pc.contenders.drivers.slice(0, 8);
    const lead = pc.drivers[0];
    const already = before.clinched.driver;
    html += `<h3 class="section-h">${decided ? (already ? "Title decided · nobody can catch the champion" : "If it finished like this · nobody could catch the leader") : "Title fight · still in contention"}</h3><div class="title-fight">` +
      rivals.map((d, i) => {
        const behind = lead.after - d.after, maxP = d.after + pc.maxRemaining.driver;
        const sub = i === 0 ? (decided ? `<span class="champ-badge">🏆 ${already ? "CHAMPION" : "WOULD BE CHAMPION"}</span>` : "Leader")
          : decided ? `−${fmtPts(behind)} · can reach ${fmtPts(maxP)} at most` : `−${fmtPts(behind)} · max ${fmtPts(maxP)}`;
        return `<div class="contender ${i === 0 ? "leader" : ""}" style="--c:#${d.color || "888888"}">` +
          `${badge(d.team || d.constructor, d.color)} <b>${esc(d.code || d.name)}</b><div class="pts">${fmtPts(d.after)} pts</div>` +
          `<div class="sub">${sub}${live && d.gained ? ` · <span class="gain">+${d.gained} now</span>` : ""}</div></div>`;
      }).join("") +
      `</div>`;

    const arrow = (a, b) => (a == null || b == null || a === b ? '<span class="muted">–</span>' : a > b ? `<span class="chg up">▲${a - b}</span>` : `<span class="chg down">▼${b - a}</span>`);
    const liveCols = (x) => `<td class="n">${fmtPts(x.before)}</td><td class="n gain">${x.gained ? "+" + x.gained : ""}</td><td class="n"><b>${fmtPts(x.after)}</b></td>`;
    const plainCols = (x) => `<td class="n">${x.wins || 0}</td><td class="n"><b>${fmtPts(x.before)}</b></td>`;
    html += standingsTables(pc.drivers, pc.constructors, live ? {
      extraHead: "<th>BEFORE</th><th>NOW</th><th>PROJECTED</th>", extraD: liveCols, extraC: liveCols,
      posD: (d) => d.posAfter, posC: (c) => c.posAfter, arrowD: (d) => arrow(d.posBefore, d.posAfter), arrowC: (c) => arrow(c.posBefore, c.posAfter),
      dimD: (d) => !d.inSession, titleD: "Drivers", titleC: "Constructors",
    } : { extraD: plainCols, extraC: plainCols, posD: (d) => d.posBefore, posC: (c) => c.posBefore, dimD: (d) => !d.inSession, titleD: "Drivers", titleC: "Constructors" });
    box.innerHTML = html;
  }

  // ---------- starting grid ----------
  function renderGrid() {
    const eng = state.engine, box = $("gridBody");
    const g = eng.grid(state.t);
    if (!g) { box.innerHTML = '<div class="view-msg">Practice sessions don\'t set a grid. Open a Qualifying, Sprint Qualifying, Sprint or Race session.</div>'; return; }
    const target = eng.isSprint ? "sprint" : "race";
    const note = g.fromQualifying
      ? (g.provisional ? `<b>PROVISIONAL</b> · the ${target} grid if qualifying ended right now. ` : `Grid for the ${target}, from the qualifying result. `) +
        "Before any grid penalties, which the stewards publish separately."
      : `Starting grid for this ${target}, as the cars lined up (from timing data).`;
    const time = (r) => {
      if (!g.fromQualifying) return r.gridPos ? "" : "";
      const v = r.out ? r.q[r.out - 1] : [...r.q].reverse().find((x) => x != null);
      return v == null ? "No time" : fmtLap(v);
    };
    box.innerHTML = `<p class="grid-note">${note}</p><div class="start-grid">` + g.rows.map((r, i) =>
      `<div class="slot" style="--c:#${r.color}"><span class="gp">${i + 1}</span>${badge(r.team, r.color)} <b>${esc(r.code)}</b>${esc(r.name)}` +
      `<span class="t">${esc(r.team)}${time(r) ? " · " + time(r) : ""}</span></div>`).join("") + `</div>`;
  }

  // ---------- timeline strip ----------
  function buildTimeline() {
    const eng = state.engine, strip = $("tlStrip");
    const span = eng.endT - eng.startT || 1;
    const pct = (t) => (((t - eng.startT) / span) * 100).toFixed(3) + "%";
    let html = "";
    if (eng.isRace) {
      eng.lapStarts.forEach((t, lap) => {
        if (t == null || !(lap === 1 || lap % 10 === 0)) return;
        html += `<div class="tl-tick" style="left:${pct(t)}"><span>L${lap}</span></div>`;
      });
    } else {
      // Mark every 10 minutes of session time, and qualifying segment starts.
      for (let m = 0; eng.sessionStartT + m * 60 <= eng.endT; m += 10) {
        html += `<div class="tl-tick" style="left:${pct(eng.sessionStartT + m * 60)}"><span>${m}′</span></div>`;
      }
    }
    for (const p of eng.periods) {
      const w = Math.max(0.4, ((p.end - p.start) / span) * 100);
      html += `<div class="tl-seg ${p.type}" data-t="${p.start}" style="left:${pct(p.start)};width:${w}%" title="${PERIOD_NAME[p.type]}"></div>`;
    }
    for (const i of eng.incidents) {
      if (i.type === "sc" || i.type === "vsc" || i.type === "red") continue;
      html += `<div class="tl-pin pin-${i.type}" data-t="${i.t}" style="left:${pct(i.t)}" title="${esc(i.message)}"></div>`;
    }
    strip.innerHTML = html;
  }

  function seek(t) {
    if (!state.engine) return;
    state.t = Math.max(state.engine.startT, Math.min(state.engine.endT, t));
    if (state.live) setFollow(false);
    render(true);
  }

  // ---------- season home ----------
  const fmtDate = (iso, opts) => (iso ? new Date(iso).toLocaleDateString(undefined, opts || { day: "numeric", month: "short" }) : "TBC");

  function seasonColour(code, consId) {
    const S = state.season;
    const d = S.drivers.find((x) => x.code === code);
    if (d && d.color) return d.color;
    const c = S.constructors.find((x) => x.id === consId);
    return (c && c.color) || "8a8f98";
  }

  function titleState(list, remaining) {
    const maxLeft = remaining.races * 25 + remaining.sprints * 8;
    if (list.length < 2) return { decided: false, maxLeft };
    return { decided: list[0].points - list[1].points > maxLeft, maxLeft, lead: list[0].points - list[1].points };
  }

  function renderSeason() {
    const box = $("seasonBody"), S = state.season;
    if (!S) {
      box.innerHTML = `<div class="view-msg">${state.seasonError ? "Season unavailable: " + esc(state.seasonError) : "Loading the season…"}</div>`;
      return;
    }
    const demo = S.source === "demo";
    const next = S.rounds.find((r) => r.status === "next");
    const last = [...S.rounds].reverse().find((r) => r.status === "done");
    const dTitle = titleState(S.drivers, S.remaining), cTitle = titleState(S.constructors, S.remaining);
    const leader = S.drivers[0], cLeader = S.constructors[0];

    const tab = state.homeTab || "overview";
    const nav = `<div class="subnav home-nav" id="homeNav">${[["overview", "Overview"], ["standings", "Standings"], ["teams", "Teams"]]
      .map(([k, l]) => `<button data-k="${k}" class="${tab === k ? "on" : ""}">${l}</button>`).join("")}</div>`;
    const foot = `<div class="season-foot"><span>${demo ? "<b>Fictional demo season</b> (simulated data)" : `Results &amp; standings: Jolpica-F1 · timing &amp; team colours: OpenF1 · updated ${new Date(S.fetched_at).toLocaleString()}`}</span>` +
      (state.mode === "bridge" ? `<button id="seasonRefresh">↻ Refresh</button><button id="seasonDemo">Try the simulated demo weekend</button>` : "") +
      `<span>Unofficial fan project, not associated with Formula 1.</span></div>`;
    if (tab === "standings") { box.innerHTML = nav + seasonStandingsHtml(S) + foot; return; }
    if (tab === "teams") { box.innerHTML = nav + teamsHtml(S) + foot; return; }
    const warn = S.openf1_error && state.mode === "bridge"
      ? `<div class="season-warn">OpenF1 didn't answer just now, so some weekends may show no sessions. <button class="linkbtn" id="seasonRetry">↻ Try again</button></div>` : "";
    let html = nav + warn + `<div class="season-hero">`;
    if (next) {
      html += `<div class="hero-card hero-next"><div class="k">NEXT · ROUND ${next.round} OF ${S.rounds.length}${next.sprint ? " · SPRINT WEEKEND" : ""}</div>` +
        `<h2>${esc(next.name)}</h2><div class="sub">${esc(next.circuit || "")}${next.locality ? " · " + esc(next.locality) : ""} · ` +
        `${fmtDate(next.date, { weekday: "short", day: "numeric", month: "short" })}, ${next.date ? new Date(next.date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""} your time</div>` +
        `<div class="countdown" id="seasonCountdown" data-t="${esc(next.date || "")}"></div>` +
        `<div class="ics-row"><button class="ics-btn" data-ics="${next.round}">📅 Add this weekend to my calendar</button>` +
        `<button class="ics-btn ghost" data-ics="rest">All remaining races</button></div></div>`;
    } else {
      html += `<div class="hero-card hero-next"><div class="k">SEASON COMPLETE</div><h2>${S.year} is in the books</h2>` +
        `<div class="sub">${S.rounds.length} rounds · ${esc(leader ? leader.name : "")} is the champion</div></div>`;
    }
    if (leader) {
      html += `<div class="hero-card hero-leader" style="--c:#${leader.color || "888888"}"><div class="k">DRIVERS' CHAMPIONSHIP</div>` +
        `<h2 class="clickable" data-driver="${esc(leader.code)}" title="Open profile">${face(leader.code, "lg", leader.color) || badge(leader.constructor, leader.color)} ${esc(leader.name)}</h2><div class="pts">${fmtPts(leader.points)} pts</div>` +
        `<div class="sub">${S.drivers[1] ? `+${fmtPts(dTitle.lead)} over ${esc(S.drivers[1].code)}` : ""} · ${leader.wins} win${leader.wins === 1 ? "" : "s"}</div>` +
        (dTitle.decided ? `<span class="champ-badge">🏆 ${next ? "CHAMPION (DECIDED)" : "CHAMPION"}</span>` : `<div class="sub">${dTitle.maxLeft} pts still available</div>`) + `</div>`;
    }
    if (cLeader) {
      html += `<div class="hero-card hero-leader" style="--c:#${cLeader.color || "888888"}"><div class="k">CONSTRUCTORS' CHAMPIONSHIP</div>` +
        `<h2>${badge(cLeader.name, cLeader.color)} ${esc(cLeader.name)}</h2><div class="pts">${fmtPts(cLeader.points)} pts</div>` +
        `<div class="sub">${S.constructors[1] ? `+${fmtPts(cTitle.lead)} over ${esc(S.constructors[1].name)}` : ""}</div>` +
        (cTitle.decided ? `<span class="champ-badge">🏆 ${next ? "CHAMPIONS (DECIDED)" : "CHAMPIONS"}</span>` : "") + `</div>`;
    }
    html += `</div>`;

    // Download-everything panel (bridge only)
    if (state.mode === "bridge" && !demo) {
      const finished = S.rounds.flatMap((r) => (r.sessions || []).filter((x) => x.available));
      const saved = finished.filter((x) => x.cached).length;
      html += `<div class="dl-panel" id="dlPanel"><div><b>Offline mode</b> · ${saved} of ${finished.length} finished sessions saved on this computer` +
        `${saved < finished.length ? " · download the rest once and every session opens instantly" : " · everything opens instantly ⚡"}</div>` +
        `<div class="dl-actions">${saved < finished.length ? `<button class="btn" id="dlAll">⬇ Download whole season</button><button class="btn ghost" id="dlFast" title="Timing only, no Track Map: about twice as fast">⬇ Timing only (faster)</button>` : ""}</div>` +
        `<div class="dl-progress" id="dlProgress" hidden><div class="bar"><i id="dlBar"></i></div><span id="dlText"></span><button class="btn ghost" id="dlStop">Stop</button></div></div>`;
    }

    // Calendar
    html += `<div class="season-h"><h3>${S.year} calendar</h3><span class="hint">${S.done.length} of ${S.rounds.length} rounds done · click a round to open its sessions</span></div><div class="calendar">`;
    for (const r of S.rounds) {
      const ready = (r.sessions || []).some((x) => x.cached);
      const tags = (r.status === "next" ? '<span class="mini-tag next">NEXT</span>' : "") + (r.sprint ? '<span class="mini-tag">SPRINT</span>' : "") +
        (ready && r.status === "done" ? '<span class="mini-tag ready" title="Saved locally: opens instantly">⚡</span>' : "");
      const wxTag = r.weather ? `<span class="cal-wx" title="Race conditions (from the saved session)">${r.weather.wet ? "🌧 Wet" : "☀️ " + (r.weather.track_avg != null ? Math.round(r.weather.track_avg) + "°" : "Dry")}</span>` : "";
      const win = r.winner ? `<div class="win">🏆 ${badge(r.winner.constructor, r.winner.color || seasonColour(r.winner.code, r.winner.constructor_id))}<b>${esc(r.winner.code)}</b>${wxTag}</div>`
        : r.status === "next" ? `<div class="win muted">Up next</div>` : "";
      html += `<div class="rnd ${r.status}" data-round="${r.round}"><div class="tagrow">${tags}</div><div class="no">R${String(r.round).padStart(2, "0")} · ${fmtDate(r.date)}</div>` +
        `<div class="nm">${esc((r.name || "").replace(/ Grand Prix$/, " GP"))}</div><div class="dt">${esc(r.locality || r.circuit || "")}</div>${win}</div>`;
    }
    html += `</div>`;

    // Points progression + standings
    const tg = (id, key, opts) => `<span class="seg-toggle" id="${id}">` + opts.map(([k, label]) =>
      `<button data-k="${k}" class="${state[key] === k ? "on" : ""}">${label}</button>`).join("") + `</span>`;
    html += `<div class="season-h"><h3>Championship battle</h3><div class="prog-tools">` +
      tg("progToggle", "seasonChart", [["drivers", "Drivers"], ["constructors", "Constructors"]]) +
      tg("progMode", "progMode", [["points", "Points"], ["gap", "Gap to leader"]]) + `</div></div>` +
      `<div class="prog-wrap" id="progWrap"><svg class="prog-svg" id="progSvg" role="img" aria-label="Championship points after each round"></svg>` +
      `<div class="prog-tip" id="progTip" hidden></div></div><div class="prog-legend" id="progLegend"></div>`;

    html += `<div class="season-h"><h3>Standings</h3><button class="linkbtn" data-home="standings">Full standings →</button></div>` +
      standingsTables(S.drivers.slice(0, 5), S.constructors.slice(0, 5), {
        extraD: (x) => `<td class="n">${x.wins}</td><td class="n"><b>${fmtPts(x.points)}</b></td>`,
        extraC: (x) => `<td class="n">${x.wins}</td><td class="n"><b>${fmtPts(x.points)}</b></td>`, titleD: "Drivers · top 5", titleC: "Constructors · top 5", clickable: true });

    html += foot;
    box.innerHTML = html;
    renderProgression();
    tickCountdown();
  }

  /** Interactive championship chart: points (or gap to the leader) after every round. */
  function standingsTables(drivers, constructors, opts = {}) {
    const extraHead = opts.extraHead || "", extraD = opts.extraD || (() => ""), extraC = opts.extraC || (() => "");
    const posD = opts.posD || ((d) => d.position), posC = opts.posC || ((c) => c.position);
    const dRows = drivers.map((d) => `<tr class="${opts.dimD && opts.dimD(d) ? "notin" : ""} ${opts.clickable ? "clickable" : ""}" ${opts.clickable ? `data-driver="${esc(d.code)}" title="Open ${esc(d.name)}'s profile"` : ""} style="--team:#${d.color || "444444"}"><td class="p">${posD(d)}</td>` +
      (opts.arrowD ? `<td>${opts.arrowD(d)}</td>` : "") +
      `<td class="lg">${teamLogo(teamName(d), d.color)}</td><td class="cb">${codeBox(d.code || "", d.color)}</td>` +
      `<td class="nm">${esc(d.name)}</td>${extraD(d)}</tr>`).join("");
    const cRows = constructors.map((c) => `<tr style="--team:#${c.color || "444444"}"><td class="p">${posC(c)}</td>` +
      (opts.arrowC ? `<td>${opts.arrowC(c)}</td>` : "") +
      `<td class="lg">${teamLogo(teamName(c), c.color)}</td><td class="nm">${esc(fullTeamName(c))}</td>${extraC(c)}</tr>`).join("");
    const arrowTh = opts.arrowD ? "<th></th>" : "";
    return `<div class="season-cols"><div><div class="season-h"><h3>${opts.titleD || "Drivers' standings"}</h3>${opts.noteD || ""}</div>` +
      `<table class="champ-table std-table"><thead><tr><th>POS</th>${arrowTh}<th></th><th></th><th>DRIVER</th>${extraHead || "<th>WINS</th><th>PTS</th>"}</tr></thead><tbody>${dRows}</tbody></table></div>` +
      `<div><div class="season-h"><h3>${opts.titleC || "Constructors' standings"}</h3></div>` +
      `<table class="champ-table std-table"><thead><tr><th>POS</th>${opts.arrowC ? "<th></th>" : ""}<th></th><th>TEAM</th>${opts.extraHeadC || extraHead || "<th>WINS</th><th>PTS</th>"}</tr></thead><tbody>${cRows}</tbody></table></div></div>`;
  }

  function seasonStandingsHtml(S) {
    const wp = (x) => `<td class="n">${x.wins}</td><td class="n"><b>${fmtPts(x.points)}</b></td>`;
    return standingsTables(S.drivers, S.constructors, { extraD: wp, extraC: wp, clickable: true,
      noteD: `<span class="hint">after round ${S.done[S.done.length - 1] || 0}</span>` });
  }

  // ---------- calendar export (.ics for Google / Apple / Outlook) ----------
  const SESSION_MIN = { race: 120, sprint: 45, qualifying: 60, sprint_qualifying: 45, practice: 60 };
  function icsEvents(r) {
    const list = (r.sessions || []).filter((x) => x.date_start);
    if (list.length) return list.map((x) => ({ start: x.date_start, min: SESSION_MIN[PitwallEngine.inferType(x.name)] || 60, title: `${r.name} · ${x.name}`, uid: `s${x.session_key}` }));
    return r.date ? [{ start: r.date, min: 120, title: r.name, uid: `r${r.round}` }] : [];
  }
  function downloadIcs(rounds, filename) {
    const stamp = (d) => new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const clean = (t) => String(t).replace(/([,;\\])/g, "\\$1");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//PitWall Box//F1 calendar//EN", "CALSCALE:GREGORIAN", "X-WR-CALNAME:F1 " + (state.season ? state.season.year : "")];
    for (const r of rounds) for (const ev of icsEvents(r)) {
      const end = new Date(new Date(ev.start).getTime() + ev.min * 60000);
      lines.push("BEGIN:VEVENT", `UID:${ev.uid}-${state.season ? state.season.year : ""}@pitwall-box`, `DTSTAMP:${stamp(Date.now())}`,
        `DTSTART:${stamp(ev.start)}`, `DTEND:${stamp(end)}`, `SUMMARY:${clean("🏁 " + ev.title)}`,
        `LOCATION:${clean([r.circuit, r.locality, r.country].filter(Boolean).join(", "))}`,
        "BEGIN:VALARM", "TRIGGER:-PT30M", "ACTION:DISPLAY", `DESCRIPTION:${clean(ev.title)} starts in 30 minutes`, "END:VALARM", "END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\r\n")], { type: "text/calendar" }));
    a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast("CALENDAR SAVED", `${filename}: open it to add to Google, Apple or Outlook Calendar (30-min reminders included).`);
  }
  function icsClick(e) {
    const b = e.target.closest("[data-ics]");
    if (!b || !state.season) return false;
    const S = state.season, k = b.dataset.ics;
    if (k === "rest") downloadIcs(S.rounds.filter((r) => r.status !== "done"), `f1-${S.year}-remaining.ics`);
    else { const r = S.rounds.find((x) => String(x.round) === k); if (r) downloadIcs([r], `f1-${S.year}-round-${r.round}.ics`); }
    return true;
  }

  /** Teams page: one card per team, like the official teams page, ordered by the championship. */
  function teamsHtml(S) {
    const pos = (p) => (p == null ? "–" : "P" + p);
    const form = (f) => (f || []).map((x) => `<span class="form ${x.pos == null ? "dnf" : x.pos <= 3 ? "pod" : x.pos <= 10 ? "pts" : ""}" title="Round ${x.round}">${x.pos == null ? "DNF" : x.pos}</span>`).join("");
    const cards = S.constructors.map((c) => {
      const codes = c.lineup && c.lineup.length ? c.lineup : S.drivers.filter((d) => d.constructor_id === c.id).slice(0, 2).map((d) => d.code);
      const drivers = codes.map((code) => S.drivers.find((d) => d.code === code)).filter(Boolean);
      return `<div class="team-card" style="--c:#${c.color || "888888"}"><div class="team-top"><span class="team-pos">${c.position}</span>` +
        `${teamLogo(teamName(c), c.color, "lg")}<div><div class="team-name">${esc(fullTeamName(c))}</div>` +
        `<div class="sub">${fmtPts(c.points)} pts · ${c.wins} win${c.wins === 1 ? "" : "s"} · ${c.podiums || 0} podium${c.podiums === 1 ? "" : "s"}${c.best ? " · best " + pos(c.best) : ""}</div></div></div>` +
        `<div class="team-drivers">${drivers.map((d) => `<div class="team-driver clickable" data-driver="${esc(d.code)}" title="Open ${esc(d.name)}'s profile">${face(d.code, "lg", c.color) || `<div class="td-num" style="color:${inkFor(c.color) === "#0b0d12" && document.documentElement.dataset.theme === "light" ? "var(--muted)" : "#" + (c.color || "888888")}">${d.number ?? ""}</div>`}` +
          `<div class="td-main"><div>${codeBox(d.code, d.color || c.color)} <b>${esc(d.name)}</b>${d.number != null && state.faces && state.faces.get(d.code) ? ` <span class="td-no">#${d.number}</span>` : ""}</div>` +
          `<div class="sub">P${d.position} in the championship · ${fmtPts(d.points)} pts · ${d.wins} win${d.wins === 1 ? "" : "s"} · ${d.podiums || 0} podium${d.podiums === 1 ? "" : "s"}${d.dnfs ? ` · ${d.dnfs} DNF` : ""}</div>` +
          `<div class="td-form"><span class="hint">Last ${(d.form || []).length}:</span>${form(d.form)}</div></div></div>`).join("")}</div></div>`;
    }).join("");
    const hint = !state.logos.size && state.mode === "bridge"
      ? `<p class="method">Logo spots show the team colour until you add the logo files: put <code>mercedes.png</code>, <code>ferrari.png</code>, <code>red-bull-racing.png</code>, <code>mclaren.png</code>, <code>racing-bulls.png</code>, <code>alpine.png</code>, <code>haas.png</code>, <code>audi.png</code>, <code>williams.png</code>, <code>aston-martin.png</code> and <code>cadillac.png</code> in <code>frontend/logos</code> and restart.</p>` : "";
    return `<div class="season-h"><h3>${S.year} teams</h3><span class="hint">ordered by the Constructors' Championship · line-ups from the latest race</span></div>${hint}<div class="teams-grid">${cards}</div>`;
  }

  function renderProgression() {
    const S = state.season, svg = $("progSvg"), wrap = $("progWrap");
    if (!svg) return;
    const kind = state.seasonChart, gapMode = state.progMode === "gap";
    const all = kind === "drivers"
      ? S.drivers.slice(0, 10).map((d) => ({ key: d.code, label: d.code, full: d.name, color: d.color || "8a8f98", team: d.constructor, tid: d.constructor_id, pts: S.progression.drivers[d.code] || [] }))
      : S.constructors.map((c) => ({ key: c.id, label: c.name, full: c.name, color: c.color || "8a8f98", team: c.name, tid: c.id, pts: S.progression.constructors[c.id] || [] }));
    const n = S.progression.rounds.length;
    $("progLegend").innerHTML = all.map((sr) =>
      `<button data-key="${esc(sr.key)}" class="${state.progHidden.has(sr.key) ? "off" : ""}" style="--c:#${sr.color}"><i></i>${badge(sr.team, sr.color)}${esc(sr.label)}</button>`).join("") +
      (state.progHidden.size ? `<button class="reset" data-key="__all">Show all</button>` : "");
    const W = Math.max(320, wrap.clientWidth - 20), H = 340;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    if (!n) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="axis">No races completed yet</text>`; return; }

    // Leader's points after each round (for gap mode) over ALL entries, not just the visible ones.
    const pool = kind === "drivers" ? Object.values(S.progression.drivers) : Object.values(S.progression.constructors);
    const leaderAt = S.progression.rounds.map((_, i) => Math.max(0, ...pool.map((p) => p[i] || 0)));
    const series = all.filter((sr) => !state.progHidden.has(sr.key)).map((sr) => ({
      ...sr, vals: sr.pts.map((v, i) => (gapMode ? v - leaderAt[i] : v)),
    }));
    const P = { l: 52, r: 96, t: 18, b: 30 };
    const total = S.rounds.length;
    const vals = series.flatMap((x) => x.vals);
    let lo = gapMode ? Math.min(0, ...vals) : 0, hi = gapMode ? 0 : Math.max(1, ...vals);
    const pad = (hi - lo || 1) * 0.06;
    if (gapMode) lo -= pad; else hi += pad;
    const x = (i) => P.l + (i / Math.max(1, total - 1)) * (W - P.l - P.r);
    const y = (v) => P.t + ((hi - v) / (hi - lo || 1)) * (H - P.t - P.b);
    const roundIdx = S.progression.rounds.map((r) => S.rounds.findIndex((q) => q.round === r));
    const span = hi - lo;
    const step = span > 600 ? 100 : span > 250 ? 50 : span > 100 ? 25 : 10;
    let out = "";
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      out += `<line class="grid ${v === 0 ? "zero" : ""}" x1="${P.l}" x2="${W - P.r}" y1="${y(v)}" y2="${y(v)}"/>` +
        `<text class="axis" x="${P.l - 8}" y="${y(v) + 4}" text-anchor="end">${gapMode && v < 0 ? v : v}</text>`;
    }
    const every = total > 18 && W < 900 ? 3 : total > 12 ? 2 : 1;
    for (let i = 0; i < total; i += every) out += `<text class="axis" x="${x(i)}" y="${H - 10}" text-anchor="middle">R${S.rounds[i].round}</text>`;
    // Future rounds shaded, so the "still to race" part of the season is visible.
    const lastDone = roundIdx[roundIdx.length - 1];
    if (lastDone < total - 1) out += `<rect class="future" x="${x(lastDone)}" y="${P.t}" width="${x(total - 1) - x(lastDone)}" height="${H - P.t - P.b}"/><text class="axis" x="${(x(lastDone) + x(total - 1)) / 2}" y="${gapMode ? (P.t + H - P.b) / 2 : H - P.b - 8}" text-anchor="middle">to come</text>`;
    const seenTeam = new Set();
    const labels = [];
    for (const sr of series) {
      const dash = kind === "drivers" && seenTeam.has(sr.tid);
      seenTeam.add(sr.tid);
      const pts = sr.vals.map((v, i) => [x(roundIdx[i]), y(v)]);
      const d = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");
      out += `<path class="ln ${dash ? "dash" : ""}" data-key="${esc(sr.key)}" d="${d}" stroke="${lineColor(sr.color)}"/>`;
      const [lx, ly] = pts[pts.length - 1];
      out += `<circle cx="${lx}" cy="${ly}" r="4" fill="${lineColor(sr.color)}" style="stroke:var(--panel)" stroke-width="2"/>`;
      labels.push({ y: ly, x: lx, text: sr.label, color: sr.color });
    }
    labels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 14) labels[i].y = labels[i - 1].y + 14;
    for (const l of labels) out += `<text class="end" x="${l.x + 9}" y="${l.y + 4}" fill="${lineColor(l.color)}">${esc(l.text.length > 14 ? l.text.slice(0, 13) + "…" : l.text)}</text>`;
    out += `<line class="hover-line" id="progHover" x1="0" x2="0" y1="${P.t}" y2="${H - P.b}" visibility="hidden"/>` +
      `<rect class="hit" x="${P.l}" y="${P.t}" width="${W - P.l - P.r}" height="${H - P.t - P.b}"/>`;
    svg.innerHTML = out;

    // Hover: nearest completed round -> vertical line + tooltip with everyone's value.
    const tip = $("progTip"), hover = $("progHover");
    const hit = svg.querySelector(".hit");
    hit.addEventListener("mousemove", (e) => {
      const r = svg.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * W;
      let best = 0;
      roundIdx.forEach((ri, i) => { if (Math.abs(x(ri) - px) < Math.abs(x(roundIdx[best]) - px)) best = i; });
      const rx = x(roundIdx[best]);
      hover.setAttribute("x1", rx); hover.setAttribute("x2", rx); hover.setAttribute("visibility", "visible");
      const round = S.rounds[roundIdx[best]];
      const rows = series.map((sr) => ({ sr, v: sr.vals[best] })).sort((a, b) => b.v - a.v);
      tip.innerHTML = `<b>R${round.round} · ${esc((round.name || "").replace(/ Grand Prix$/, " GP"))}</b>` +
        (round.winner ? `<div class="muted">Winner: ${esc(round.winner.code)}</div>` : "") +
        rows.map(({ sr, v }) => `<div class="tip-row"><i style="background:#${sr.color}"></i>${esc(sr.label)}<span>${gapMode ? (v === 0 ? "leader" : fmtPts(v)) : fmtPts(v)}</span></div>`).join("");
      tip.hidden = false;
      const tx = (rx / W) * r.width;
      tip.style.left = Math.min(r.width - tip.offsetWidth - 8, Math.max(8, tx + 14)) + "px";
      tip.style.top = "14px";
    });
    hit.addEventListener("mouseleave", () => { tip.hidden = true; hover.setAttribute("visibility", "hidden"); });
  }

  function tickCountdown() {
    const el = $("seasonCountdown");
    if (!el || !el.dataset.t) return;
    let s = (new Date(el.dataset.t) - Date.now()) / 1000;
    if (s <= 0) { // race time has passed but no results are published yet
      el.innerHTML = `<div class="sub">${s > -3 * 3600 ? "🟢 Race underway" : "🏁 Race finished · results being confirmed"}</div>`;
      return;
    }
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60), sec = Math.floor(s - m * 60);
    el.innerHTML = [[d, "DAYS"], [h, "HRS"], [m, "MIN"], [sec, "SEC"]]
      .map(([v, k]) => `<div><b>${String(v).padStart(2, "0")}</b><span>${k}</span></div>`).join("");
  }
  setInterval(() => { if (state.view === "season") tickCountdown(); }, 1000);

  // ---------- driver profile ----------
  function openProfile(code) {
    const S = state.season;
    const d = S && S.drivers.find((x) => x.code === code);
    if (!d) return;
    const team = S.constructors.find((c) => c.id === d.constructor_id) || {};
    const mateCode = (team.lineup || []).find((c) => c !== code) ||
      (S.drivers.find((x) => x.constructor_id === d.constructor_id && x.code !== code) || {}).code;
    const mate = S.drivers.find((x) => x.code === mateCode);
    const res = d.results || [];
    const fin = res.filter((r) => r.pos != null);
    const avg = fin.length ? (fin.reduce((a, r) => a + r.pos, 0) / fin.length).toFixed(1) : "–";
    const color = d.color || team.color || "888888";

    // head-to-head with the teammate, race by race (both classified)
    let ahead = 0, behind = 0;
    if (mate) {
      const mres = new Map((mate.results || []).map((r) => [r.round, r]));
      for (const r of res) {
        const m = mres.get(r.round);
        if (!m || r.pos == null || m.pos == null) continue;
        if (r.pos < m.pos) ahead++; else if (m.pos < r.pos) behind++;
      }
    }

    const stat = (v, l) => `<div class="pf-stat"><b>${v}</b><span>${l}</span></div>`;
    const chips = S.rounds.filter((r) => r.status === "done").map((r) => {
      const x = res.find((e) => e.round === r.round);
      const cls = !x ? "none" : x.pos == null ? "dnf" : x.pos === 1 ? "win" : x.pos <= 3 ? "pod" : x.pos <= 10 ? "pts" : "";
      const label = !x ? "–" : x.pos == null ? "DNF" : x.pos;
      const tip = `R${r.round} ${r.name}: ${!x ? "did not start" : x.pos == null ? (x.status || "DNF") : "P" + x.pos}${x && x.grid ? ` (from P${x.grid})` : ""}${x && x.points ? ` · ${fmtPts(x.points)} pts` : ""}`;
      return `<span class="pf-chip ${cls}" title="${esc(tip)}"><small>R${r.round}</small>${label}</span>`;
    }).join("");

    $("roundCard").innerHTML =
      `<button class="round-close" id="roundClose" aria-label="Close">✕</button>` +
      `<div class="pf-head" style="--c:#${color}">${face(code, "xxl", color)}` +
      `<div><div class="pf-name">${esc(d.name)}</div>` +
      `<div class="pf-sub">${codeBox(code, color)}${d.number != null ? `<span class="pf-num">#${d.number}</span>` : ""}` +
      `${teamLogo(teamName(team.id ? team : d), color)}<span>${esc(fullTeamName(team.id ? team : d))}</span></div>` +
      `<div class="pf-champ">P${d.position} in the ${S.year} championship · <b>${fmtPts(d.points)} pts</b></div></div></div>` +
      `<div class="pf-stats">${stat(d.wins, "Wins")}${stat(d.podiums || 0, "Podiums")}${stat(d.best ? "P" + d.best : "–", "Best finish")}` +
      `${stat(avg, "Avg finish")}${stat(d.dnfs || 0, "DNFs")}${stat(d.starts || res.length, "Starts")}</div>` +
      (mate ? `<div class="pf-h2h"><div class="pf-h2h-title">vs teammate ${face(mate.code, "sm", mate.color || color)}<b>${esc(mate.name)}</b></div>` +
        `<div class="pf-bar"><span style="flex:${ahead || 0.0001};background:#${color};color:${inkFor(color)};box-shadow:inset 0 0 0 1px #0000001a">${ahead}</span><span style="flex:${behind || 0.0001}">${behind}</span></div>` +
        `<div class="pf-h2h-legend"><span>Finished ahead in ${ahead} race${ahead === 1 ? "" : "s"}</span><span>${fmtPts(d.points)} – ${fmtPts(mate.points)} pts</span></div></div>` : "") +
      `<div class="pf-chart">${profileChart(d, mate, color)}</div>` +
      `<div class="pf-results-title">Results by round <span class="hint">hover for details</span></div><div class="pf-results">${chips}</div>`;
    $("roundOverlay").hidden = false;
  }

  /** Cumulative points across the season: driver vs teammate. */
  function profileChart(d, mate, color) {
    const P = state.season.progression || {};
    const a = (P.drivers || {})[d.code], b = mate ? (P.drivers || {})[mate.code] : null;
    if (!a || a.length < 2) return "";
    const W = 560, H = 170, L = 36, R = 12, T = 10, B = 22;
    const max = Math.max(1, ...a, ...(b || []));
    const n = a.length;
    const x = (i) => L + (i / (n - 1)) * (W - L - R), y = (v) => T + (1 - v / max) * (H - T - B);
    const path = (vals) => vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
    const ticks = [0, 0.5, 1].map((f) => Math.round(max * f));
    const rounds = P.rounds || [];
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Points through the season">` +
      ticks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" class="grid"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" class="axis">${t}</text>`).join("") +
      [0, Math.floor((n - 1) / 2), n - 1].map((i) => `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" class="axis">R${rounds[i] ?? i + 1}</text>`).join("") +
      (b ? `<path d="${path(b)}" class="ln mate"/>` : "") +
      `<path d="${path(a)}" class="ln" stroke="${lineColor(color)}"/>` +
      `<circle cx="${x(n - 1)}" cy="${y(a[n - 1])}" r="4" fill="${lineColor(color)}"/>` +
      `</svg><div class="pf-legend"><span><i style="background:${lineColor(color)}"></i>${esc(d.code)}</span>${b ? `<span><i class="mate"></i>${esc(mate.code)}</span>` : ""}<span class="hint">points through the season</span></div>`;
  }

  function openRound(rnd) {
    const S = state.season, r = S.rounds.find((x) => x.round === rnd);
    if (!r) return;
    const standalone = state.mode === "standalone";
    const isStatic = state.mode === "static";
    const embeddedKeys = new Set((state.embedded || []).map((e) => e.bundle.session.key));
    const pod = r.podium && r.podium.length ? `<div class="podium">${r.podium.map((c, i) =>
      `<div class="clickable" data-driver="${esc(c)}" title="Open profile">${face(c, "lg", seasonColour(c))}<small>P${i + 1}</small>${badge(S.drivers.find((d) => d.code === c)?.constructor || "", seasonColour(c))} ${esc(c)}</div>`).join("")}</div>` : "";
    const btns = (r.sessions || []).length ? r.sessions.map((x) => {
      const here = standalone ? embeddedKeys.has(x.session_key) : isStatic ? x.cached : x.available;
      const note = standalone || isStatic ? (here ? '<small class="ready">ready</small>' : "<small>not included in this site</small>")
        : !x.available ? `<small>${fmtDate(x.date_start, { weekday: "short", day: "numeric", month: "short" })}</small>`
          : x.cached ? '<small class="ready">⚡ saved · opens instantly</small>' : "<small>first open downloads it (~2 min)</small>";
      const redo = !standalone && !isStatic && x.cached ? `<button class="sess-redo" data-redo="${x.session_key}" title="Download ${esc(x.label)} again from OpenF1">↻</button>` : "";
      return `<div class="sess-wrap"><button class="sess-btn" data-key="${x.session_key}" ${here ? "" : "disabled"}><span>${esc(x.label)}</span>${note}</button>${redo}</div>`;
    }).join("") : `<div class="sub">${r.status === "done"
      ? `No sessions listed for this round${S.openf1_error ? " because OpenF1 couldn't be reached just now" : ""}. <button class="linkbtn" id="seasonRetry">↻ Try again</button>`
      : "Sessions appear here once the weekend starts."}</div>`;
    $("roundCard").innerHTML = `<button class="round-close" id="roundClose" aria-label="Close">✕</button>` +
      `<div class="sub">ROUND ${r.round} · ${fmtDate(r.date, { weekday: "short", day: "numeric", month: "long" })}${r.sprint ? " · SPRINT WEEKEND" : ""}</div>` +
      `<h2>${esc(r.name)}</h2><div class="sub">${esc(r.circuit || "")}${r.locality ? " · " + esc(r.locality) : ""}${r.country ? ", " + esc(r.country) : ""}</div>` +
      pod + (r.sprint_winner ? `<div class="sub">Sprint winner: <b>${esc(r.sprint_winner.code)}</b></div>` : "") +
      `<div class="sess-btns">${btns}</div>` +
      (r.status !== "done" ? `<div class="ics-row"><button class="ics-btn" data-ics="${r.round}">📅 Add to my calendar</button></div>` : "");
    $("roundOverlay").hidden = false;
  }

  async function openSession(key, refresh = false) {
    $("roundOverlay").hidden = true;
    if (state.mode === "standalone") {
      const i = (state.embedded || []).findIndex((e) => e.bundle.session.key === key);
      if (i >= 0) { $("embedSelect").value = String(i); loadBundle(state.embedded[i].bundle); setView("leaderboard"); }
      return;
    }
    if (state.mode === "static") {
      showOverlay("Loading session…");
      try {
        const r = await fetch(`${window.PITWALL_STATIC}sessions/${key}.json`);
        if (!r.ok) throw new Error(r.statusText);
        loadBundle(await r.json());
        setView("leaderboard");
      } catch (e) { toast("LOAD FAILED", e.message); } finally { showOverlay(""); }
      return;
    }
    await stopLive();
    $("embedSelect").hidden = true;
    try {
      const bundle = await withProgress(
        "Downloading session data from OpenF1… The first open of a session takes a minute or two (the free API allows 30 requests a minute). After that it opens instantly.",
        () => api(`/api/sessions/${key}/bundle${refresh ? "?refresh=true" : ""}`));
      if (!bundle.laps || !bundle.laps.length) {
        toast("NO TIMING DATA", "OpenF1 sent this session without laps. Try ↻ re-download in a few minutes.");
        return;
      }
      loadBundle(bundle);
      if (refresh || bundle.map_missing !== undefined) loadSeason();
      setView("leaderboard");
      if (bundle.map_missing) toast("NO TRACK MAP", "OpenF1 didn't send the car positions, so this session opened without the map. Press ↻ on it later to try again.", "", true);
      // Keep the footer picker in sync, so Simulate live uses this session.
      const r = state.season && state.season.rounds.find((x) => (x.sessions || []).some((y) => y.session_key === key));
      if (r && state.meetings.size) {
        for (const [mk, m] of state.meetings) if (m.sessions.some((y) => y.session_key === key)) { $("raceSelect").value = String(mk); fillSessions(); }
        $("sessionSelect").value = String(key);
      }
    } catch (e) {
      toast("COULDN'T OPEN THIS SESSION", `${e.message} — check the terminal running uvicorn for details, then try again.`, "", true);
    }
  }

  async function startPrefetch(withMap) {
    try { await api(`/api/prefetch/start?map=${withMap}`); } catch (e) { toast("DOWNLOAD", e.message); return; }
    pollPrefetch();
  }

  async function pollPrefetch() {
    let st;
    try { st = await api("/api/prefetch/status"); } catch { return; }
    const box = $("dlProgress");
    if (box) {
      box.hidden = false;
      const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
      $("dlBar").style.width = pct + "%";
      $("dlText").textContent = `${st.message || ""}${st.running && st.eta_min != null ? ` · about ${st.eta_min} min left` : ""}`;
      $("dlStop").hidden = !st.running;
      for (const b of ["dlAll", "dlFast"]) if ($(b)) $(b).disabled = st.running;
    }
    if (st.running) { setTimeout(pollPrefetch, 1500); return; }
    if (st.errors && st.errors.length) toast("DOWNLOAD", `${st.errors.length} session(s) failed; run it again to retry them.`);
    if (st.finished_at) { toast("DOWNLOAD", st.message, "green"); loadSeason(); }
  }

  async function loadSeason(refresh = false) {
    try {
      state.season = await api(`/api/season${refresh ? "?refresh=true" : ""}`);
      state.seasonError = null;
    } catch (e) { state.seasonError = e.message; }
    if (state.view === "season") setView("season");
    $("homeBtn").hidden = !state.season || state.view === "season";
  }

  let shownError = false;
  window.addEventListener("error", (ev) => {
    if (shownError) return;
    shownError = true;
    toast("DISPLAY ERROR", `${ev.message} (${String(ev.filename || "").split("/").pop()}:${ev.lineno}). Send a screenshot of this so it can be fixed.`, "", true);
  });

  // ---------- main render ----------
  function render(force) {
    if (state.view === "season") { if (force) renderSeason(); return; }
    if (!state.engine) return;
    const s = state.engine.stateAt(state.t);
    const sv = sessionView(s);
    state.lastState = s;
    state.lastSV = sv;
    renderHeader(s, sv);
    checkChampAlerts(s, sv);
    switch (state.view) {
      case "leaderboard": renderTiming(s, sv); break;
      case "map": renderMapCars(s); renderMapList(sv); break;
      case "driver": renderDriver(s, sv); break;
      case "trace": renderAnalysis(s, sv); break;
      case "control": renderIncidents(s); break;
      case "champ": renderChamp(s, sv); break;
      case "grid": renderGrid(); break;
      default: break;
    }
    const { startT, endT } = state.engine;
    if (force || document.activeElement !== $("scrubber")) {
      $("scrubber").value = Math.round(((state.t - startT) / (endT - startT || 1)) * 1000);
    }
    state.lastStatus = s.track.status;
  }

  // ---------- playback / live follow loop ----------
  function frame(now) {
    const eng = state.engine;
    if (eng) {
      const dt = state.lastFrame ? Math.min(0.5, (now - state.lastFrame) / 1000) : 0;
      const prev = state.t;
      if (state.live && state.live.follow) {
        const edge = eng.endT - LIVE_DELAY_S;
        state.t = Math.min(edge, state.t + dt * state.live.speed);
        if (edge - state.t > 20) state.t = edge;
        state.t = Math.max(eng.startT, state.t);
      } else if (state.playing) {
        state.t = Math.min(eng.endT, state.t + dt * state.speed);
        if (state.t >= eng.endT && !state.live) setPlaying(false);
      }
      processAlerts(prev, state.t);
      if (state.t !== prev && state.view === "map" && state.lastState && now - state.lastRender < RENDER_EVERY_MS) renderMapCars(state.lastState);
    }
    state.lastFrame = now;
    // When paused with nothing new, redraw only once a second (clock, live data) instead of 5x.
    const idle = !state.playing && !(state.live) && state.t === state.lastRenderT && state.view === state.lastRenderView;
    if (now - state.lastRender >= (idle ? 1000 : RENDER_EVERY_MS)) {
      state.lastRender = now; state.lastRenderT = state.t; state.lastRenderView = state.view; render();
    }
    requestAnimationFrame(frame);
  }

  function setPlaying(on) {
    state.playing = on;
    $("playBtn").textContent = on ? "❚❚" : "▶";
    $("playBtn").setAttribute("aria-label", on ? "Pause" : "Play");
  }

  function setFollow(on) {
    if (!state.live) return;
    state.live.follow = on;
    $("liveEdgeBtn").hidden = on;
    setPlaying(on || state.playing);
  }

  function setView(view) {
    if (!ALL_VIEWS.includes(view)) view = "leaderboard";
    if (view !== "season" && !state.engine && state.season) view = "season"; // nothing loaded yet
    state.view = view;
    document.body.classList.toggle("home", view === "season");
    $("sessionTitle").textContent = view === "season"
      ? (state.season ? `${state.season.year} Formula 1 season${state.season.source === "demo" ? " · fictional demo" : ""}` : "Loading the season…")
      : state.sessionTitle || "";
    $("homeBtn").hidden = !state.season || view === "season";
    if (state.season) $("homeBtn").textContent = `◀ ${state.season.year} Season`;
    for (const b of document.querySelectorAll(".tab")) b.classList.toggle("active", b.dataset.view === view);
    for (const v of ALL_VIEWS) $("view-" + v).classList.toggle("active", v === view);
    if (location.hash !== "#" + view) history.replaceState(null, "", "#" + view);
    if (view === "map" && state.engine) requestAnimationFrame(applyMapView);
    render(true);
  }

  function setFocus(num) {
    state.focus = num;
    $("focusSelect").value = String(num);
    render(true);
  }

  // ---------- loading ----------
  function setBadge() {
    const eng = state.engine, badgeEl = $("sourceBadge");
    if (eng.source === "demo") { badgeEl.textContent = "DEMO · SIMULATED DATA"; badgeEl.className = "badge demo"; }
    else if (eng.source === "live") { badgeEl.textContent = "● LIVE · OPENF1"; badgeEl.className = "badge live"; }
    else if (eng.source === "live-sim") { badgeEl.textContent = `● SIMULATED LIVE · ${state.live ? state.live.speed : 1}×`; badgeEl.className = "badge live"; }
    else { badgeEl.textContent = "REPLAY · OPENF1"; badgeEl.className = "badge replay"; }
  }

  function fillFocusSelect(eng) {
    const teams = new Map();
    for (const d of eng.drivers) { if (!teams.has(d.team)) teams.set(d.team, []); teams.get(d.team).push(d); }
    $("focusSelect").innerHTML = [...teams.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([team, ds]) =>
      `<optgroup label="${esc(team)}">` + ds.sort((a, b) => a.code.localeCompare(b.code))
        .map((d) => `<option value="${d.num}">${esc(d.code)} · ${esc(d.name)}</option>`).join("") + `</optgroup>`).join("");
  }

  /** Install a bundle. keepTime=true is used by live updates (same session, more data). */
  /** Older or partial downloads may lack some lists; fill them so nothing breaks. */
  function normaliseBundle(b) {
    b.locations = PitwallEngine.unpackLocations(b.locations);
    for (const k of ["drivers", "positions", "intervals", "laps", "stints", "pits", "race_control", "locations", "weather"]) {
      if (!Array.isArray(b[k])) b[k] = [];
    }
    b.session = b.session || {};
    if (!b.session.type) b.session.type = PitwallEngine.inferType ? PitwallEngine.inferType(b.session.name) : "race";
    if (b.track && !Array.isArray(b.track.outline)) b.track.outline = [];
    return b;
  }

  function loadBundle(bundle, keepTime = false) {
    normaliseBundle(bundle);
    for (const d of bundle.drivers || []) d.name = niceName(d.name);
    if (!keepTime) { state.champLeader = null; state.champClinched = false; if (!state.champAuto) state.champFrozenT = null; }
    const prevTrack = state.engine && state.engine.track;
    const eng = PitwallEngine.create(bundle);
    state.engine = eng;
    state.bundle = bundle;
    if (!keepTime) {
      state.rows.forEach((el) => el.remove());
      state.rows.clear();
      state.t = Math.max(eng.startT, (eng.isRace ? eng.raceStartT : eng.sessionStartT) - 20);
      state.lastStatus = null;
      setPlaying(false);
      const sess = eng.session;
      state.sessionTitle = [sess.year, sess.country !== sess.location ? sess.country : null,
        sess.location || sess.circuit, SHORT[sess.name] || sess.name].filter(Boolean).join(" · ");
      $("sessionTitle").textContent = state.sessionTitle;
      fillFocusSelect(eng);
      if (!eng.drivers.some((d) => d.num === state.focus)) {
        state.focus = eng.stateAt(eng.raceStartT).rows[0]?.num ?? eng.drivers[0]?.num;
      }
      $("focusSelect").value = String(state.focus);
      if (eng.source !== "demo") fetchChampionship(sess.key);
    }
    setBadge();
    const trackChanged = !prevTrack || !eng.track || prevTrack.outline.length !== eng.track.outline.length ||
      prevTrack.outline[0][0] !== eng.track.outline[0][0];
    if (!keepTime || trackChanged || !state.map) buildMap(keepTime && !trackChanged);
    buildTimeline();
    render(true);
  }

  function setEmbedded(list, pick) {
    state.embedded = list;
    const sel = $("embedSelect");
    sel.innerHTML = list.map((e, i) => `<option value="${i}">${esc(e.label)}</option>`).join("");
    sel.hidden = list.length < 2;
    const idx = Math.max(0, Math.min(list.length - 1, pick ?? list.length - 1));
    sel.value = String(idx);
    loadBundle(list[idx].bundle);
  }

  function showOverlay(text) { $("overlayText").textContent = text; $("overlay").hidden = !text; }

  async function api(path) {
    const res = await fetch(path);
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).detail || msg; } catch { /* not JSON */ }
      throw new Error(msg);
    }
    return res.json();
  }

  async function withProgress(initial, work) {
    showOverlay(initial);
    const timer = setInterval(async () => {
      try { const p = await api("/api/progress"); if (p.message) showOverlay(p.message); } catch { /* ignore */ }
    }, 1000);
    try { return await work(); } finally { clearInterval(timer); showOverlay(""); }
  }

  /** Season -> Grand Prix weekends -> sessions (FP1 … Race). */
  async function loadRaces() {
    const year = $("yearSelect").value;
    $("raceSelect").innerHTML = "<option>Loading…</option>";
    $("sessionSelect").innerHTML = "";
    try {
      const sessions = await api(`/api/sessions?year=${year}`);
      const now = new Date();
      state.meetings = new Map();
      for (const s of sessions.sort((a, b) => String(a.date_start).localeCompare(String(b.date_start)))) {
        if (s.date_start && new Date(s.date_start) > now) continue; // not run yet
        const k = s.meeting_key ?? s.location;
        if (!state.meetings.has(k)) state.meetings.set(k, { label: `${s.country_name || ""} · ${s.location || ""}`, sessions: [] });
        state.meetings.get(k).sessions.push(s);
      }
      const keys = [...state.meetings.keys()];
      $("raceSelect").innerHTML = keys.map((k) => `<option value="${esc(k)}">${esc(state.meetings.get(k).label)}</option>`).join("")
        || "<option value=''>No sessions yet</option>";
      const want = store.get("lastMeeting", null);
      $("raceSelect").value = want != null && state.meetings.has(isNaN(want) ? want : Number(want)) ? String(want) : String(keys[keys.length - 1] ?? "");
      fillSessions();
    } catch (e) {
      $("raceSelect").innerHTML = "<option value=''>Couldn't load sessions</option>";
      toast("OPENF1", "Couldn't load the season: " + e.message);
    }
  }

  function fillSessions() {
    const raw = $("raceSelect").value;
    const m = state.meetings.get(isNaN(raw) || raw === "" ? raw : Number(raw)) || state.meetings.get(raw);
    if (!m) { $("sessionSelect").innerHTML = ""; return; }
    $("sessionSelect").innerHTML = m.sessions.map((s) => `<option value="${s.session_key}">${esc(SHORT[s.session_name] || s.session_name)}</option>`).join("");
    $("sessionSelect").value = String(m.sessions[m.sessions.length - 1].session_key);
  }

  async function loadRace() {
    const key = $("sessionSelect").value;
    if (!key) return;
    await stopLive();
    store.set("lastMeeting", $("raceSelect").value);
    $("loadBtn").disabled = true;
    $("embedSelect").hidden = true;
    try {
      const bundle = await withProgress(
        "Downloading session data from OpenF1… The first load takes a minute or two (the free API allows 30 requests a minute). After that it opens instantly from the local cache.",
        () => api(`/api/sessions/${key}/bundle`));
      loadBundle(bundle);
    } catch (e) { toast("LOAD FAILED", e.message); }
    finally { $("loadBtn").disabled = false; }
  }

  // ---------- live mode ----------
  function mergeDelta(bundle, d) {
    if (d.full) return d.full;
    if (!bundle) return null;
    if (d.replace) Object.assign(bundle, d.replace);
    if (d.append) {
      for (const [k, rows] of Object.entries(d.append)) {
        if (!rows || !rows.length) continue;
        const arr = bundle[k] || (bundle[k] = []);
        const inOrder = !arr.length || rows[0][0] >= arr[arr.length - 1][0];
        for (const r of rows) arr.push(r);
        if (!inOrder) arr.sort((a, b) => a[0] - b[0]);
      }
    }
    return bundle;
  }

  async function pollLive() {
    const live = state.live;
    if (!live) return;
    try {
      const d = await api(`/api/live/delta?cursor=${live.cursor}`);
      if (state.live !== live) return;
      const st = d.status || {};
      if (st.state === "error") { toast("LIVE FAILED", st.error || "unknown error"); await stopLive(); showOverlay(""); return; }
      if (st.error) console.warn("live:", st.error);
      if (d.cursor !== live.cursor && (d.full || d.append || d.replace)) {
        const first = !state.bundle || (state.bundle.source !== "live" && state.bundle.source !== "live-sim");
        const merged = mergeDelta(first ? null : state.bundle, d);
        live.cursor = d.cursor;
        if (merged) {
          loadBundle(merged, !first);
          if (first) { showOverlay(""); setFollow(true); state.t = Math.max(state.engine.startT, state.engine.endT - LIVE_DELAY_S); }
        }
      }
      if (st.state === "finished") toast("LIVE", "Session finished: you can now scrub through all of it.", "green");
      if (st.state === "finished" || st.state === "stopped") { live.ended = true; return; }
    } catch (e) {
      console.warn("live poll failed", e);
    }
    live.timer = setTimeout(pollLive, LIVE_POLL_MS);
  }

  async function startLive(mode) {
    const key = $("sessionSelect").value;
    if (mode === "simulate" && !key) { toast("SIMULATE LIVE", "Pick a session first"); return; }
    await stopLive();
    $("embedSelect").hidden = true;
    const speed = mode === "simulate" ? Number($("speedSelect").value) : 1;
    const qs = mode === "simulate" ? `mode=simulate&session_key=${key}&speed=${speed}` : "mode=openf1";
    try { await api(`/api/live/start?${qs}`); } catch (e) { toast("LIVE FAILED", e.message); return; }
    state.live = { mode, cursor: 0, follow: true, speed, timer: null };
    state.bundle = null;
    showOverlay(mode === "simulate" ? "Preparing simulated live… (the first time, the session is downloaded from OpenF1)" : "Connecting to the live session…");
    const prog = setInterval(async () => {
      if (!state.live || state.bundle) { clearInterval(prog); return; }
      try { const p = await api("/api/progress"); if (p.message) showOverlay(p.message); } catch { /* ignore */ }
    }, 1000);
    pollLive();
  }

  async function stopLive() {
    if (!state.live) return;
    clearTimeout(state.live.timer);
    state.live = null;
    $("liveEdgeBtn").hidden = true;
    try { await api("/api/live/stop"); } catch { /* bridge may be gone */ }
  }

  // ---------- init ----------
  function wireMap() {
    const wrap = $("mapWrap");
    wrap.addEventListener("wheel", (e) => {
      if (!state.map) return;
      e.preventDefault();
      zoomMap(e.deltaY < 0 ? 1.18 : 1 / 1.18, svgPoint(e));
    }, { passive: false });
    let drag = null;
    wrap.addEventListener("pointerdown", (e) => {
      if (!state.map || e.target.closest(".map-ctrls")) return;
      drag = { x: e.clientX, y: e.clientY, cx: state.mapView.cx, cy: state.mapView.cy };
      state.dragMoved = false;
    });
    window.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const m = $("trackSvg").getScreenCTM();
      if (!m) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) {
        state.dragMoved = true;
        wrap.classList.add("dragging");
        if (state.mapView.follow) setMapFollow(false);
      }
      if (state.dragMoved) {
        state.mapView.cx = drag.cx - dx / m.a;
        state.mapView.cy = drag.cy - dy / m.d;
        applyMapView();
      }
    });
    window.addEventListener("pointerup", () => {
      if (!drag) return;
      drag = null;
      wrap.classList.remove("dragging");
      setTimeout(() => { state.dragMoved = false; }, 0);
    });
    $("zoomIn").addEventListener("click", () => zoomMap(1.5));
    $("zoomOut").addEventListener("click", () => zoomMap(1 / 1.5));
    $("zoomReset").addEventListener("click", () => {
      if (!state.map) return;
      setMapFollow(false);
      Object.assign(state.mapView, { k: 1, cx: state.map.W / 2, cy: state.map.H / 2 });
      applyMapView();
    });
    $("followBtn").addEventListener("click", () => setMapFollow(!state.mapView.follow));
  }

  async function init() {
    for (const b of document.querySelectorAll(".tab")) b.addEventListener("click", () => setView(b.dataset.view));
    $("playBtn").addEventListener("click", () => {
      if (!state.engine) return;
      if (state.live) { if (state.live.follow) setFollow(false); setPlaying(!state.playing); return; }
      if (state.t >= state.engine.endT) state.t = state.engine.startT;
      setPlaying(!state.playing);
    });
    $("speedSelect").addEventListener("change", (e) => { state.speed = Number(e.target.value); });
    $("scrubber").addEventListener("input", (e) => {
      if (!state.engine) return;
      const { startT, endT } = state.engine;
      seek(startT + (Number(e.target.value) / 1000) * (endT - startT));
    });
    $("tlStrip").addEventListener("click", (e) => {
      const el = e.target.closest("[data-t]");
      if (el) seek(Number(el.dataset.t) - 5);
    });
    for (const id of ["periodsPanel", "incidentList"]) {
      $(id).addEventListener("click", (e) => {
        const el = e.target.closest("[data-t]");
        if (el) { seek(Number(el.dataset.t) - 5); setView("map"); }
      });
    }
    $("ana-overtakes").addEventListener("click", (e) => {
      const b = e.target.closest("[data-replay]");
      if (!b) return;
      setFocus(Number(b.dataset.num));
      seek(Number(b.dataset.replay) - 3);
      state.speed = 5; $("speedSelect").value = "5";
      setView("map");
      setMapFollow(true);
      setPlaying(true);
    });
    $("ana-tyres").addEventListener("change", (e) => { if (e.target.id === "pwDriver") setFocus(Number(e.target.value)); });
    $("anaNav").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-k]");
      if (b) { state.anaTab = b.dataset.k; render(true); }
    });
    for (const id of ["mapList", "traceLegend", "sessTable"]) {
      $(id).addEventListener("click", (e) => {
        const el = e.target.closest("[data-num]");
        if (el) setFocus(Number(el.dataset.num));
      });
    }
    $("embedSelect").addEventListener("change", (e) => {
      if (state.embedded) loadBundle(state.embedded[Number(e.target.value)].bundle);
    });
    wireMap();
    $("liveEdgeBtn").addEventListener("click", () => setFollow(true));
    $("homeBtn").addEventListener("click", () => setView("season"));
    const applyTheme = (t) => {
      document.documentElement.dataset.theme = t;
      store.set("theme", t);
      $("themeBtn").textContent = t === "light" ? "🌙 Dark" : "☀️ Light";
      if (state.engine) buildMap(true); // map colours come from the theme
      render(true);
    };
    $("themeBtn").addEventListener("click", () => applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light"));
    $("themeBtn").textContent = document.documentElement.dataset.theme === "light" ? "🌙 Dark" : "☀️ Light";
    $("seasonBody").addEventListener("click", (e) => {
      if (e.target.closest("#seasonRetry")) { $("roundOverlay").hidden = true; loadSeason(true); return; }
      if (icsClick(e)) return;
      const pd = e.target.closest("[data-driver]");
      if (pd) { openProfile(pd.dataset.driver); return; }
      const hn = e.target.closest("#homeNav button, [data-home]");
      if (hn) { state.homeTab = hn.dataset.k || hn.dataset.home; renderSeason(); $("seasonBody").parentElement.scrollTop = 0; return; }
      const rnd = e.target.closest(".rnd");
      if (rnd) return openRound(Number(rnd.dataset.round));
      const t = e.target.closest("#progToggle button");
      if (t) { state.seasonChart = t.dataset.k; state.progHidden.clear(); renderSeason(); return; }
      const m = e.target.closest("#progMode button");
      if (m) { state.progMode = m.dataset.k; renderSeason(); return; }
      const lg = e.target.closest("#progLegend button");
      if (lg) {
        if (lg.dataset.key === "__all") state.progHidden.clear();
        else if (state.progHidden.has(lg.dataset.key)) state.progHidden.delete(lg.dataset.key);
        else state.progHidden.add(lg.dataset.key);
        renderProgression();
        return;
      }
      if (e.target.closest("#seasonRefresh")) { loadSeason(true); return; }
      if (e.target.closest("#dlAll")) { startPrefetch(true); return; }
      if (e.target.closest("#dlFast")) { startPrefetch(false); return; }
      if (e.target.closest("#dlStop")) { api("/api/prefetch/stop"); return; }
      if (e.target.closest("#seasonDemo")) { api("/api/demo/weekend").then((w) => { setEmbedded(w); setView("leaderboard"); }); }
    });
    $("roundOverlay").addEventListener("click", (e) => {
      if (e.target.id === "roundOverlay" || e.target.closest("#roundClose")) { $("roundOverlay").hidden = true; return; }
      if (e.target.closest("#seasonRetry")) { $("roundOverlay").hidden = true; loadSeason(true); return; }
      if (icsClick(e)) return;
      const pd = e.target.closest("[data-driver]");
      if (pd) { openProfile(pd.dataset.driver); return; }
      const b = e.target.closest(".sess-btn");
      if (b && !b.disabled) openSession(Number(b.dataset.key));
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("roundOverlay").hidden = true; });
    $("fFace").addEventListener("click", () => {
      const r = state.lastSV && state.engine && state.focus != null ? (state.lastSV.rows || []).find((x) => x.num === state.focus) : null;
      const img = $("fFace").querySelector("img");
      const code = r ? r.code : img && img.alt;
      if (code && state.season && state.season.drivers.some((d) => d.code === code)) openProfile(code);
    });
    $("champAutoBtn").addEventListener("click", () => setChampAuto(!state.champAuto));
    setChampAuto(state.champAuto);
    $("focusSelect").addEventListener("change", (e) => setFocus(Number(e.target.value)));
    $("h2hSelect").addEventListener("change", (e) => { state.h2h = Number(e.target.value); render(true); });
    $("favBtn").addEventListener("click", () => {
      state.favorite = state.favorite === state.focus ? null : state.focus;
      store.set("favorite", state.favorite);
      render(true);
    });
    $("soundBtn").addEventListener("click", async () => {
      state.sound = !state.sound;
      try {
        if (state.sound && !state.audio) state.audio = new (window.AudioContext || window.webkitAudioContext)();
        if (state.audio && state.audio.state === "suspended") await state.audio.resume();
      } catch { state.sound = false; toast("SOUND", "This browser blocked audio"); }
      $("soundBtn").textContent = state.sound ? "🔊 Sound" : "🔇 Sound";
      $("soundBtn").setAttribute("aria-pressed", String(state.sound));
      beep([[880, 0.08]]);
    });
    document.addEventListener("keydown", (e) => {
      if (e.target.matches("input, select, textarea")) return;
      if (e.key >= "1" && e.key <= String(VIEWS.length)) setView(VIEWS[Number(e.key) - 1]);
      else if (e.key === " ") { e.preventDefault(); $("playBtn").click(); }
      else if (e.key === "ArrowRight" && state.engine) seek(state.t + 30);
      else if (e.key === "ArrowLeft" && state.engine) seek(state.t - 30);
      else if ((e.key === "+" || e.key === "=") && state.view === "map") zoomMap(1.5);
      else if (e.key === "-" && state.view === "map") zoomMap(1 / 1.5);
    });
    window.addEventListener("hashchange", () => setView(location.hash.slice(1)));
    window.addEventListener("resize", () => {
      if (state.engine) buildMap(true);
      if (state.view === "season" && state.season) renderProgression();
    });
    setView(location.hash.slice(1) || "leaderboard");
    requestAnimationFrame(frame);
    loadLogos();
    loadFaces();

    // Data source: embedded sessions (standalone page) or the local Python bridge.
    const embedded = (window.PITWALL_EMBEDDED_BUNDLES && (window.PITWALL_EMBEDDED_BUNDLES.length || window.PITWALL_SEASON) ? window.PITWALL_EMBEDDED_BUNDLES : null) ||
      (window.PITWALL_EMBEDDED_BUNDLE ? [{ label: "Session", bundle: window.PITWALL_EMBEDDED_BUNDLE }] : null);
    if (window.PITWALL_STATIC) { // a published static site: season + sessions as JSON files
      state.mode = "static";
      setView("season");
      try {
        const r = await fetch(window.PITWALL_STATIC + "season.json");
        if (!r.ok) throw new Error(r.statusText);
        state.season = await r.json();
      } catch (e) { state.seasonError = e.message; }
      setView("season");
      return;
    }
    if (window.PITWALL_SEASON) state.season = window.PITWALL_SEASON;
    if (embedded && !embedded.length && state.season) { // season-only page
      state.mode = "standalone";
      setView("season");
      return;
    }
    if (embedded) {
      state.mode = "standalone";
      setEmbedded(embedded);
      if (state.season && !location.hash) setView("season");
      const demo = state.engine.source === "demo";
      toast(demo ? "DEMO MODE" : "REPLAY",
        demo ? "Fictional demo season. Open a round from the calendar, or switch FP1 / Qualifying / Race at the bottom right."
          : "Press ▶ or Space to start. Switch sessions at the bottom right.", "green");
      return;
    }
    try {
      const health = await api("/api/health");
      state.mode = "bridge";
      $("sessionPicker").hidden = false;
      if (!health.authenticated) $("goLiveBtn").title += " (needs an OpenF1 Sponsor account during the session)";
      const thisYear = new Date().getFullYear();
      $("yearSelect").innerHTML = Array.from({ length: thisYear - 2022 }, (_, i) => thisYear - i)
        .map((y) => `<option>${y}</option>`).join("");
      $("yearSelect").addEventListener("change", loadRaces);
      $("raceSelect").addEventListener("change", fillSessions);
      $("loadBtn").addEventListener("click", loadRace);
      $("simLiveBtn").addEventListener("click", () => startLive("simulate"));
      $("goLiveBtn").addEventListener("click", () => startLive("openf1"));
      $("demoBtn").addEventListener("click", async () => { await stopLive(); setEmbedded(await api("/api/demo/weekend")); setView("leaderboard"); });
      $("yearSelect").hidden = true; // focus: one season (set PITWALL_SEASON to change it)
      setView("season");
      await loadSeason();
      api("/api/prefetch/status").then((st) => { if (st.running) pollPrefetch(); }).catch(() => {});
      if (state.season) {
        $("yearSelect").innerHTML = `<option>${state.season.year}</option>`;
        if (!state.engine && location.hash && location.hash !== "#season") setView("season");
      } else {
        setEmbedded(await api("/api/demo/weekend")); // offline fallback
        toast("SEASON", "Couldn't load the season (" + state.seasonError + "). Showing the demo instead.");
      }
      loadRaces();
    } catch (err) {
      console.error("startup failed:", err);
      showOverlay("Can't reach the PitWall Box bridge. Start it with:  uvicorn backend.main:app  and open http://localhost:8000");
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
