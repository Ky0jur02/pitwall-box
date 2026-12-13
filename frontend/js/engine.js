/*
 * PitWall Box replay engine.
 *
 * Takes a replay bundle (see backend/bundler.py for the format) and answers
 * "what did the race look like at time t?" in O(drivers * log n).
 * Pure logic, no DOM: it runs in the browser and in Node for tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PitwallEngine = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const PIT_LANE_S = 25; // a car counts as "in pit" this long after its pit entry

  /** Index of the last row whose time (row[0]) is <= t, or -1. */
  function lastIndexLE(rows, t) {
    let lo = 0, hi = rows.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid][0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  function groupBy(rows, keyIndex) {
    const map = new Map();
    for (const row of rows) {
      const k = row[keyIndex];
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(row);
    }
    return map;
  }

  /** Track status from race-control messages up to time t. */
  function trackStatus(raceControl, t) {
    const s = {
      started: false, red: false, sc: false, scEnding: false, vsc: false,
      chequered: false, trackYellow: null, sectors: new Map(), lastMessage: null,
    };
    const end = lastIndexLE(raceControl, t);
    for (let i = 0; i <= end; i++) {
      const [, category, flag, scope, sector, message] = raceControl[i];
      const msg = (message || "").toUpperCase();
      s.lastMessage = message;
      if (category === "SafetyCar") {
        if (msg.includes("VIRTUAL SAFETY CAR DEPLOYED")) s.vsc = true;
        else if (msg.includes("VIRTUAL SAFETY CAR ENDING")) s.vsc = false;
        else if (msg.includes("SAFETY CAR DEPLOYED")) { s.sc = true; s.scEnding = false; }
        else if (msg.includes("SAFETY CAR IN THIS LAP")) s.scEnding = true;
        continue;
      }
      if (category !== "Flag" || !flag) continue;
      const f = flag.toUpperCase();
      if (f === "BLUE" || scope === "Driver") continue; // per-driver flags don't change track status
      if (f === "RED") { s.red = true; }
      else if (f === "GREEN") {
        // A green after a chequered flag = the next qualifying segment starting.
        s.started = true; s.red = false; s.sc = false; s.scEnding = false; s.vsc = false; s.chequered = false;
        s.trackYellow = null; s.sectors.clear();
      } else if (f === "CHEQUERED") { s.chequered = true; }
      else if (f === "CLEAR") {
        if (scope === "Sector" && sector != null) s.sectors.delete(sector);
        else { s.sectors.clear(); s.trackYellow = null; }
      } else if (f === "YELLOW" || f === "DOUBLE YELLOW") {
        if (scope === "Sector" && sector != null) s.sectors.set(sector, f);
        else s.trackYellow = f;
      }
    }

    const yellows = [...s.sectors.values()];
    if (s.trackYellow) yellows.push(s.trackYellow);
    let status;
    if (s.chequered) status = "CHEQUERED";
    else if (s.red) status = "RED";
    else if (s.sc) status = s.scEnding ? "SC_ENDING" : "SC";
    else if (s.vsc) status = "VSC";
    else if (yellows.includes("DOUBLE YELLOW")) status = "DOUBLE_YELLOW";
    else if (yellows.length) status = "YELLOW";
    else status = s.started ? "GREEN" : "PRE";

    return {
      status,
      yellowSectors: [...s.sectors.entries()].sort((a, b) => a[0] - b[0]).map(([sector, flag]) => ({ sector, flag })),
      lastMessage: s.lastMessage,
    };
  }

  const INCIDENT_RE = /INCIDENT|INVESTIGATION|PENALTY|STOPPED|RETIRED|CRASH|COLLISION|DRIVE THROUGH|BLACK AND WHITE|UNSAFE|DEBRIS|NOTED|DELETED/;

  /**
   * Neutralised periods (safety car, virtual safety car, red flag) from race control.
   * Returns [{type, start, end, ongoing}] in time order; `end` is endT when still open.
   */
  function periodsFrom(raceControl, endT) {
    const out = [], open = {};
    const begin = (type, t) => { if (!open[type]) open[type] = { type, start: t }; };
    const finish = (type, t) => { if (open[type]) { out.push({ ...open[type], end: t, ongoing: false }); delete open[type]; } };
    for (const [t, category, flag, scope, , message] of raceControl) {
      const msg = (message || "").toUpperCase();
      const f = (flag || "").toUpperCase();
      if (category === "SafetyCar") {
        if (msg.includes("VIRTUAL SAFETY CAR DEPLOYED")) begin("VSC", t);
        else if (msg.includes("VIRTUAL SAFETY CAR ENDING")) finish("VSC", t);
        else if (msg.includes("SAFETY CAR DEPLOYED")) begin("SC", t);
        continue;
      }
      if (category !== "Flag" || scope === "Driver") continue;
      if (f === "RED") { finish("SC", t); finish("VSC", t); begin("RED", t); }
      else if (f === "GREEN" || (f === "CLEAR" && scope === "Track")) { finish("SC", t); finish("VSC", t); finish("RED", t); }
      else if (f === "CHEQUERED") { finish("SC", t); finish("VSC", t); finish("RED", t); }
    }
    for (const p of Object.values(open)) out.push({ ...p, end: endT, ongoing: true });
    return out.sort((a, b) => a.start - b.start);
  }

  function incidentType(category, flag, msg) {
    if (category === "SafetyCar") return msg.includes("VIRTUAL") ? "vsc" : "sc";
    if ((flag || "").toUpperCase() === "RED") return "red";
    if (/PENALTY|DRIVE THROUGH|BLACK AND WHITE/.test(msg)) return "penalty";
    if (/STOPPED|RETIRED|CRASH/.test(msg)) return "stopped";
    return "incident";
  }

  const RACE_POINTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
  const SPRINT_POINTS = [8, 7, 6, 5, 4, 3, 2, 1];
  const DELETED_RE = /CAR (\d+)\b.*?TIME (\d+):(\d+(?:\.\d+)?) DELETED/;

  function inferType(name) {
    const n = (name || "").toLowerCase();
    if (n.includes("practice")) return "Practice";
    if (n.includes("qualifying") || n.includes("shootout")) return "Qualifying";
    return "Race";
  }

  /** Rank cars by a time (null = no time, goes last; ties broken by `tiebreak`). */
  function rankBy(nums, timeOf, tiebreak) {
    return [...nums].sort((a, b) => {
      const ta = timeOf(a), tb = timeOf(b);
      if (ta == null && tb == null) return tiebreak(a) - tiebreak(b);
      if (ta == null) return 1;
      if (tb == null) return -1;
      return ta - tb || tiebreak(a) - tiebreak(b);
    });
  }

  /**
   * Championship "if it finished like this".
   * champ: standings before the session (+ races/sprints remaining after it).
   * projected: Map(driver number -> points scored in this session), or null.
   * sessionDrivers: [{num, code, name, team, color}] from the session bundle.
   */
  function projectChampionship(champ, projected, sessionDrivers) {
    const rows = champ.drivers.map((d) => ({ ...d, before: d.points, gained: 0, color: null, num: d.number }));
    const byCode = new Map(rows.map((r) => [r.code, r]));
    const byNum = new Map(rows.filter((r) => r.number != null).map((r) => [r.number, r]));
    const teamToCons = new Map();
    const match = (sd) => byCode.get(sd.code) || byNum.get(sd.num);
    for (const sd of sessionDrivers) { const r = match(sd); if (r) teamToCons.set(sd.team, r.constructor_id); }
    for (const sd of sessionDrivers) {
      let r = match(sd);
      if (!r) { // e.g. a stand-in driver with no points yet
        r = { id: "car" + sd.num, code: sd.code, number: sd.num, num: sd.num, name: sd.name, points: 0, before: 0,
          wins: 0, position: null, constructor_id: teamToCons.get(sd.team) || sd.team, constructor: sd.team };
        rows.push(r);
      }
      r.color = sd.color; r.team = sd.team; r.num = sd.num; r.inSession = true;
      r.gained = projected ? projected.get(sd.num) || 0 : 0;
    }
    for (const r of rows) r.after = r.before + r.gained;
    const rank = (list, key) => {
      list.sort((a, b) => b[key] - a[key] || (b.wins || 0) - (a.wins || 0));
      list.forEach((r, i) => { r[key === "after" ? "posAfter" : "posBefore"] = i + 1; });
    };
    rank(rows, "before"); rank(rows, "after");

    const cons = new Map(champ.constructors.map((c) => [c.id, { ...c, before: c.points, gained: 0, color: null }]));
    for (const r of rows) {
      if (!cons.has(r.constructor_id)) cons.set(r.constructor_id, { id: r.constructor_id, name: r.constructor, points: 0, before: 0, wins: 0, gained: 0 });
      const c = cons.get(r.constructor_id);
      c.gained += r.gained;
      if (r.color && !c.color) { c.color = r.color; c.team = r.team; }
    }
    const crows = [...cons.values()];
    for (const c of crows) c.after = c.before + c.gained;
    rank(crows, "before"); rank(crows, "after");

    const rem = champ.remaining || { races: 0, sprints: 0 };
    const maxD = rem.races * RACE_POINTS[0] + rem.sprints * SPRINT_POINTS[0];
    const maxC = rem.races * (RACE_POINTS[0] + RACE_POINTS[1]) + rem.sprints * (SPRINT_POINTS[0] + SPRINT_POINTS[1]);
    const contenders = (list, max) => {
      if (!list.length) return [];
      const lead = list[0].after;
      return list.filter((r) => r.after + max >= lead).map((r) => ({ ...r, behind: lead - r.after, maxPossible: r.after + max }));
    };
    const clinched = (list, max) => list.length > 1 && list[0].after - list[1].after > max;
    return {
      drivers: rows, constructors: crows, remaining: rem,
      maxRemaining: { driver: maxD, constructor: maxC },
      contenders: { drivers: contenders(rows, maxD), constructors: contenders(crows, maxC) },
      clinched: { driver: clinched(rows, maxD), constructor: clinched(crows, maxC) },
    };
  }

  function create(bundle) {
    if (!bundle || bundle.version !== 1) throw new Error("unsupported bundle version");

    const drivers = new Map(bundle.drivers.map((d) => [d.num, d]));
    const posBy = groupBy(bundle.positions, 1);
    const intBy = groupBy(bundle.intervals, 1);
    const lapBy = groupBy(bundle.laps, 1);
    const pitBy = groupBy(bundle.pits, 1);
    const stintBy = groupBy(bundle.stints, 0);
    const rc = bundle.race_control;
    const totalLaps = bundle.session.total_laps || 0;

    // Precompute per-driver "best lap so far" so lookups stay cheap.
    const bestSoFar = new Map();
    for (const [num, laps] of lapBy) {
      let best = Infinity;
      bestSoFar.set(num, laps.map((l) => {
        if (l[3] != null && !l[4] && l[3] < best) best = l[3];
        return best === Infinity ? null : best;
      }));
    }

    const allT = [bundle.positions, bundle.laps, bundle.race_control]
      .flatMap((c) => (c.length ? [c[0][0]] : []));
    const startT = Math.min(0, ...allT);
    const endT = bundle.duration;

    // Find when the race actually starts (first track green after which laps run).
    const firstLap = bundle.laps.find((l) => l[2] === 1);
    const raceStartT = firstLap ? firstLap[0] : 0;

    // Leader lap at any time: running max of lap numbers over time-sorted laps.
    const lapMax = [];
    { let m = 0; for (const l of bundle.laps) { m = Math.max(m, l[2]); lapMax.push(m); } }
    const lapAt = (t) => { const i = lastIndexLE(bundle.laps, t); return i < 0 ? 0 : Math.min(lapMax[i], totalLaps || Infinity); };

    // Car locations for the track map: [t, num, x, y] grouped per car.
    const locBy = groupBy(bundle.locations || [], 1);
    const track = bundle.track && bundle.track.outline && bundle.track.outline.length > 10 ? bundle.track : null;

    const periods = periodsFrom(rc, endT).map((p) => ({ ...p, startLap: lapAt(p.start), endLap: lapAt(p.end) }));
    const incidents = rc
      .filter((r) => r[1] === "SafetyCar" ? /DEPLOYED/.test((r[5] || "").toUpperCase())
        : (r[2] || "").toUpperCase() === "RED" && r[3] !== "Driver" || INCIDENT_RE.test((r[5] || "").toUpperCase()))
      .map((r) => ({ t: r[0], lap: r[6] || lapAt(r[0]), type: incidentType(r[1], r[2], (r[5] || "").toUpperCase()), message: r[5] }));

    // First time each lap number is started by anyone (the leader): timeline ticks.
    const lapStarts = [];
    for (const l of bundle.laps) if (!lapStarts[l[2]]) lapStarts[l[2]] = l[0];

    function driverRow(num, t) {
      const d = drivers.get(num) || { num, code: String(num), name: `Car ${num}`, team: "", color: "8a8f98" };
      const pos = posBy.get(num) || [];
      const pIdx = lastIndexLE(pos, t);
      const position = pIdx >= 0 ? pos[pIdx][2] : (pos[0] ? pos[0][2] : 99);
      const posT = pIdx >= 0 ? pos[pIdx][0] : -Infinity;
      const gridPos = pos.length ? pos[0][2] : null;

      const ints = intBy.get(num) || [];
      const iIdx = lastIndexLE(ints, t);
      const gap = iIdx >= 0 ? ints[iIdx][2] : null;
      const interval = iIdx >= 0 ? ints[iIdx][3] : null;

      const laps = lapBy.get(num) || [];
      const lIdx = lastIndexLE(laps, t);
      const lap = lIdx >= 0 ? laps[lIdx][2] : 0;
      // Most recently *completed* lap: current lap's predecessor, or current if already finished.
      let lastLap = null, best = null, finished = false, lapStart = null;
      if (lIdx >= 0) {
        const cur = laps[lIdx];
        lapStart = cur[0];
        const curDone = cur[3] != null && cur[0] + cur[3] <= t;
        const doneIdx = curDone ? lIdx : lIdx - 1;
        if (doneIdx >= 0) {
          lastLap = laps[doneIdx][3];
          best = bestSoFar.get(num)[doneIdx];
        }
        finished = curDone && totalLaps > 0 && cur[2] >= totalLaps;
      }

      const stints = stintBy.get(num) || [];
      const effLap = Math.max(lap, 1);
      const stint = stints.find((s) => s[3] != null && s[3] <= effLap && (s[4] == null || effLap <= s[4]))
        || stints[stints.length - 1] || null;
      const compound = stint ? stint[2] : null;
      const tyreAge = stint ? (stint[5] || 0) + (effLap - (stint[3] || 1)) : null;

      const pits = pitBy.get(num) || [];
      const pitIdx = lastIndexLE(pits, t);
      const pitCount = pitIdx + 1;
      const inPit = pitIdx >= 0 && t - pits[pitIdx][0] <= PIT_LANE_S;

      return {
        num, code: d.code, name: d.name, team: d.team, color: d.color,
        position, posT, gridPos,
        gap, interval, lap, lastLap, best, finished, lapStart, retired: false,
        compound, tyreAge, stint: stint ? stint[1] : null, pitCount, inPit,
      };
    }

    function stateAt(t) {
      t = Math.max(startT, Math.min(endT, t));
      // Positions update per car as it crosses the line, so mid-lap two cars can
      // briefly claim the same place. The most recent claim wins; then renumber.
      const rows = [...drivers.keys()].map((n) => driverRow(n, t))
        .sort((a, b) => a.position - b.position || b.posT - a.posT);
      rows.forEach((r, i) => {
        r.position = i + 1;
        r.posChange = r.gridPos != null ? r.gridPos - r.position : 0;
        delete r.posT;
      });
      let fastest = null;
      for (const r of rows) if (r.best != null && (!fastest || r.best < fastest.time)) fastest = { num: r.num, time: r.best };
      const leaderLap = rows.length ? Math.max(...rows.map((r) => r.lap)) : 0;
      const rcEnd = lastIndexLE(rc, t);
      const status = trackStatus(rc, t);

      // A car is out when the field has moved on and it hasn't started a lap for
      // minutes. Not judged under a red flag, when every car is stopped.
      if (status.status !== "RED") {
        for (const r of rows) {
          r.retired = !r.finished && r.lapStart != null && leaderLap > r.lap &&
            t - r.lapStart > Math.max(240, 2.5 * (r.best || 100));
        }
      }
      return {
        t,
        lap: totalLaps ? Math.min(leaderLap, totalLaps) : leaderLap,
        totalLaps,
        track: status,
        rows,
        fastest,
        messages: rc.slice(Math.max(0, rcEnd - 49), rcEnd + 1).reverse()
          .map(([mt, category, flag, scope, sector, message, lapNo]) => ({ t: mt, category, flag, scope, sector, message, lap: lapNo })),
      };
    }

    // ------------------------------------------------- tyres & strategy ----
    const FUEL_EFFECT = 0.035; // seconds per lap gained as fuel burns off (typical F1 figure)
    const median = (xs) => { if (!xs.length) return null; const a = [...xs].sort((p, q) => p - q); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

    function lsq(points) { // y = a + b*x
      const n = points.length;
      if (n < 2) return null;
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (const [x, y] of points) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
      const den = n * sxx - sx * sx;
      if (Math.abs(den) < 1e-9) return null;
      const b = (n * sxy - sx * sy) / den, a = (sy - b * sx) / n;
      const my = sy / n;
      let ssr = 0, sst = 0;
      for (const [x, y] of points) { ssr += (y - (a + b * x)) ** 2; sst += (y - my) ** 2; }
      return { a, b, r2: sst ? 1 - ssr / sst : 0, n };
    }

    /** Clean, fuel-corrected laps with tyre compound and age, up to time t. */
    function cleanTyreLaps(t) {
      const neutral = periods.filter((p) => p.start <= t);
      const pitLaps = new Map();
      for (const p of bundle.pits) if (p[0] <= t) { if (!pitLaps.has(p[1])) pitLaps.set(p[1], new Set()); pitLaps.get(p[1]).add(p[2]); }
      const out = [];
      for (const [num, laps] of lapBy) {
        const done = laps.filter((l) => l[3] != null && l[0] + l[3] <= t);
        const valid = done.filter((l) => !l[4] && l[2] > 1 && !isDeleted(num, l[3], t));
        if (!valid.length) continue;
        const best = Math.min(...valid.map((l) => l[3]));
        const stints = stintBy.get(num) || [];
        for (const l of valid) {
          const [start, , lap, dur] = l;
          if (dur > best * 1.07) continue;                                    // slow/odd laps
          if (pitLaps.get(num)?.has(lap)) continue;                            // in-lap
          if (neutral.some((p) => start < p.end && start + dur > p.start)) continue; // SC / VSC / red
          const st = stints.find((s) => s[3] != null && s[3] <= lap && (s[4] == null || lap <= s[4]));
          if (!st || !st[2] || st[2] === "UNKNOWN") continue;
          const age = (st[5] || 0) + (lap - st[3]) + 1;
          out.push({ num, lap, start, dur, compound: st[2], stint: st[1], age, corrected: dur + FUEL_EFFECT * lap });
        }
      }
      return out;
    }

    /**
     * Tyre model up to time t: per compound, a least-squares line of
     * (fuel-corrected, driver-adjusted) lap time against tyre age.
     *   deg  = seconds lost per extra lap of tyre age
     *   base = lap time of a fresh tyre for an average driver at zero fuel
     */
    function tyreModel(t) {
      const laps = cleanTyreLaps(t);
      if (laps.length < 8) return { compounds: {}, points: [], laps: laps.length, fuel: FUEL_EFFECT };
      // Driver pace offsets: how much faster/slower each driver is than the field on comparable laps.
      const field = median(laps.map((l) => l.corrected));
      const offset = new Map();
      for (const num of new Set(laps.map((l) => l.num))) offset.set(num, median(laps.filter((l) => l.num === num).map((l) => l.corrected)) - field);
      const compounds = {};
      const points = laps.map((l) => ({ ...l, adjusted: l.corrected - offset.get(l.num) }));
      for (const c of new Set(points.map((p) => p.compound))) {
        const pts = points.filter((p) => p.compound === c);
        const fit = lsq(pts.map((p) => [p.age, p.adjusted]));
        if (!fit || pts.length < 6) continue;
        compounds[c] = { base: fit.a, deg: Math.max(0, fit.b), r2: fit.r2, laps: pts.length,
          stints: new Set(pts.map((p) => p.num + "/" + p.stint)).size, maxAge: Math.max(...pts.map((p) => p.age)) };
      }
      return { compounds, points, laps: laps.length, fuel: FUEL_EFFECT, offset };
    }

    /** Time lost by a pit stop: (in-lap + out-lap) minus two normal laps, median over the session. */
    function pitLoss(t) {
      const losses = [];
      for (const p of bundle.pits) {
        if (p[0] > t) continue;
        const laps = lapBy.get(p[1]) || [];
        const inl = laps.find((l) => l[2] === p[2]), outl = laps.find((l) => l[2] === p[2] + 1);
        const normal = median(laps.filter((l) => l[3] && !l[4] && l[2] !== p[2] && l[2] !== p[2] + 1 && l[2] > 1).map((l) => l[3]));
        if (inl && outl && inl[3] && outl[3] && normal) {
          const loss = inl[3] + outl[3] - 2 * normal;
          if (loss > 8 && loss < 60 && !periods.some((q) => inl[0] < q.end && outl[0] + outl[3] > q.start)) losses.push(loss);
        }
      }
      return { seconds: median(losses) ?? 22, measured: losses.length };
    }

    /**
     * Best way to the finish for one car from time t: stay out, or pit after k
     * more laps onto compound X. Uses the tyre model and the measured pit loss.
     */
    function pitWindow(num, t) {
      if (!isRace) return null;
      const model = tyreModel(t);
      const r = driverRow(num, t);
      const total = totalLaps || 0;
      if (!r.compound || !total || r.finished || r.retired) return null;
      const lapsLeft = total - r.lap;
      if (lapsLeft < 2) return null;
      const comps = model.compounds;
      const known = Object.keys(comps);
      if (!known.length) return null;
      const cur = comps[r.compound] || { base: median(known.map((k) => comps[k].base)), deg: median(known.map((k) => comps[k].deg)) };
      const loss = pitLoss(t).seconds;
      const used = new Set((stintBy.get(num) || []).filter((s) => s[3] <= r.lap).map((s) => s[2]));
      const age0 = r.tyreAge || 0;
      const stint = (c, fromAge, n) => { let s = 0; for (let i = 1; i <= n; i++) s += c.base + c.deg * (fromAge + i); return s; };
      const noStop = stint(cur, age0, lapsLeft);
      const options = [];
      for (const k of known) {
        const nw = comps[k];
        let best = null;
        const totals = [];
        for (let stay = 0; stay < lapsLeft; stay++) {
          const tt = stint(cur, age0, stay) + loss + stint(nw, 0, lapsLeft - stay);
          totals.push(tt);
          if (!best || tt < best.time) best = { stay, time: tt };
        }
        const win = totals.map((v, i) => [i, v]).filter(([, v]) => v <= best.time + 1.0).map(([i]) => i);
        options.push({ compound: k, stopLap: r.lap + best.stay, window: [r.lap + Math.min(...win), r.lap + Math.max(...win)],
          time: best.time, vsNow: best.time - totals[0], vsNoStop: best.time - noStop,
          satisfiesRule: used.size >= 2 || !used.has(k) });
      }
      options.sort((a, b) => a.time - b.time);
      const legal = options.filter((o) => o.satisfiesRule);
      // Dry races require two different dry compounds; using wet-weather tyres lifts the rule.
      const noStopAllowed = used.size >= 2 || used.has("INTERMEDIATE") || used.has("WET");
      const recommended = (noStopAllowed && noStop <= (legal[0]?.time ?? Infinity)) ? null : legal[0] || options[0];
      return { lap: r.lap, lapsLeft, compound: r.compound, tyreAge: age0, pitLoss: loss, noStop, noStopAllowed,
        options, recommended, usedCompounds: [...used], model };
    }

    /**
     * Undercut threat/opportunity: if the car behind pits now, how much faster is
     * its out-lap on fresh tyres than ours on worn ones, compared with the gap?
     */
    function undercut(num, t) {
      if (!isRace) return null;
      const s = stateAt(t);
      const i = s.rows.findIndex((r) => r.num === num);
      if (i < 0) return null;
      const model = tyreModel(t).compounds;
      const known = Object.keys(model);
      if (!known.length) return null;
      const freshest = known.reduce((a, b) => (model[a].base + model[a].deg < model[b].base + model[b].deg ? a : b));
      const lapOn = (row, fresh) => {
        const c = model[fresh ? freshest : row.compound] || model[freshest];
        return c.base + c.deg * (fresh ? 1 : (row.tyreAge || 0) + 1);
      };
      const res = [];
      for (const [other, rel] of [[s.rows[i + 1], "behind"], [s.rows[i - 1], "ahead"]]) {
        if (!other || other.retired || typeof (rel === "behind" ? other.interval : s.rows[i].interval) !== "number") continue;
        const gap = rel === "behind" ? other.interval : s.rows[i].interval;
        // The car that pits first gains this much per lap while the other stays out.
        const gain = rel === "behind" ? lapOn(s.rows[i], false) - lapOn(other, true) : lapOn(other, false) - lapOn(s.rows[i], true);
        res.push({ rel, code: other.code, num: other.num, gap, gain, live: gain > gap });
      }
      return res;
    }

    /**
     * Head-to-head between two cars up to time t: the gap between them after
     * every lap both completed, and lap-by-lap time differences on clean laps.
     */
    function headToHead(a, b, t) {
      const ends = (num) => {
        const m = new Map();
        for (const l of lapBy.get(num) || []) if (l[3] != null && l[0] + l[3] <= t) m.set(l[2], { end: l[0] + l[3], dur: l[3], pitOut: l[4], start: l[0] });
        return m;
      };
      const A = ends(a), B = ends(b);
      const pitLapsOf = (num) => new Set(bundle.pits.filter((p) => p[1] === num && p[0] <= t).map((p) => p[2]));
      const pa = pitLapsOf(a), pb = pitLapsOf(b);
      const gap = [], delta = [];
      for (const [lap, x] of A) {
        const y = B.get(lap);
        if (!y) continue;
        gap.push([lap, x.end - y.end]); // > 0: A crossed the line later = behind
        const neutral = periods.some((p) => x.start < p.end && x.end > p.start);
        if (lap > 1 && !x.pitOut && !y.pitOut && !pa.has(lap) && !pb.has(lap) && !neutral &&
            !isDeleted(a, x.dur, t) && !isDeleted(b, y.dur, t)) delta.push([lap, x.dur - y.dur]);
      }
      gap.sort((p, q) => p[0] - q[0]);
      delta.sort((p, q) => p[0] - q[0]);
      const md = median(delta.map((d) => d[1]));
      return { gap, delta, medianDelta: md, aFaster: delta.filter((d) => d[1] < 0).length, bFaster: delta.filter((d) => d[1] > 0).length };
    }

    /**
     * On-track overtakes up to time t. A passed B on lap L when A finished lap
     * L-1 behind B and lap L ahead of B. Ignored: lap 1 (the start), laps where
     * either car pitted (in-lap or out-lap), red-flag laps, and lapped traffic
     * (cars on different laps are never compared).
     */
    function overtakes(t) {
      if (!isRace) return [];
      const ends = new Map();
      for (const [num, laps] of lapBy) {
        const m = new Map();
        for (const l of laps) if (l[3] != null && l[0] + l[3] <= t) m.set(l[2], { start: l[0], end: l[0] + l[3] });
        ends.set(num, m);
      }
      const pitLaps = new Map([...drivers.keys()].map((n) => [n, new Set()]));
      for (const p of bundle.pits) if (p[0] <= t && pitLaps.has(p[1])) { pitLaps.get(p[1]).add(p[2]); pitLaps.get(p[1]).add(p[2] + 1); }
      for (const [num, laps] of lapBy) for (const l of laps) if (l[4]) pitLaps.get(num)?.add(l[2]);
      const reds = periods.filter((p) => p.type === "RED");
      const nums = [...drivers.keys()];
      let maxLap = 0;
      for (const m of ends.values()) for (const k of m.keys()) maxLap = Math.max(maxLap, k);
      const out = [];
      for (let L = 2; L <= maxLap; L++) {
        const both = nums.filter((n) => ends.get(n).has(L) && ends.get(n).has(L - 1) && !pitLaps.get(n).has(L) && !pitLaps.get(n).has(L - 1));
        for (const a of both) {
          const ea = ends.get(a);
          if (reds.some((p) => ea.get(L).start < p.end && ea.get(L).end > p.start)) continue;
          for (const b of both) {
            if (a === b) continue;
            const eb = ends.get(b);
            if (ea.get(L - 1).end > eb.get(L - 1).end && ea.get(L).end < eb.get(L).end) {
              const pos = 1 + nums.filter((n) => ends.get(n).has(L) && ends.get(n).get(L).end < ea.get(L).end).length
                + nums.filter((n) => !ends.get(n).has(L) && [...ends.get(n).keys()].some((k) => k > L)).length;
              out.push({ lap: L, t: ea.get(L).start + (ea.get(L).end - ea.get(L).start) / 2, lapStart: ea.get(L).start,
                by: a, passed: b, byCode: drivers.get(a)?.code, passedCode: drivers.get(b)?.code, position: pos });
            }
          }
        }
      }
      return out.sort((p, q) => p.t - q.t);
    }

    // ---------------------------------------------------------- weather ----
    const wx = bundle.weather || [];
    const wxObj = (r) => ({ t: r[0], air: r[1], track: r[2], humidity: r[3], pressure: r[4], rain: !!r[5], wind: r[6], windDir: r[7] });
    function weatherAt(t) {
      if (!wx.length) return null;
      const i = lastIndexLE(wx, t);
      return wxObj(wx[Math.max(0, i)]);
    }
    function weatherSeries(t = Infinity) { return wx.filter((r) => r[0] <= t).map(wxObj); }
    function weatherSummary() {
      if (!wx.length) return null;
      const from = isRace ? raceStartT : sessionStartT;
      const rows = wx.filter((r) => r[0] >= from).map(wxObj);
      if (!rows.length) return null;
      const avg = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0) / rows.length;
      return { wet: rows.some((r) => r.rain), wetMinutes: rows.filter((r) => r.rain).length,
        trackAvg: avg("track"), trackMax: Math.max(...rows.map((r) => r.track || 0)), airAvg: avg("air"), windAvg: avg("wind") };
    }

    /** Race-control messages and pit stops in the window (a, b]. Used for alerts. */
    // Fastest-lap progression (races and sprints): every time a completed lap beats the best so far.
    let fastestCache = null;
    function fastestLapEvents() {
      if (fastestCache) return fastestCache;
      fastestCache = [];
      if (!isRace) return fastestCache;
      const done = [];
      for (const [num, laps] of lapBy) for (const l of laps) {
        if (l[3] != null && l[3] > 0 && l[2] >= 2) done.push({ t: l[0] + l[3], num, lap: l[2], time: l[3] });
      }
      if (!done.length) return fastestCache;
      const sorted = done.map((d) => d.time).sort((x, y) => x - y);
      const median = sorted[Math.floor(sorted.length / 2)];
      done.sort((x, y) => x.t - y.t);
      let best = null;
      for (const d of done) {
        if (d.time < median * 0.7) continue;            // timing glitch, not a real lap
        if (!best || d.time < best.time - 1e-6) {
          fastestCache.push({ kind: "fastest", t: d.t, num: d.num, code: drivers.get(d.num)?.code, lap: d.lap, time: d.time,
            prev: best ? { num: best.num, code: best.code, time: best.time } : null });
          best = { num: d.num, code: drivers.get(d.num)?.code, time: d.time };
        }
      }
      return fastestCache;
    }
    /** The fastest lap of the race as it stood at time t (null before anyone has one). */
    function fastestLapAt(t) {
      const ev = fastestLapEvents();
      let cur = null;
      for (const e of ev) { if (e.t <= t) cur = e; else break; }
      return cur;
    }
    let overtakeCache = null;
    function overtakeEvents() {
      if (!overtakeCache) overtakeCache = overtakes(Infinity).map((o) => ({ kind: "overtake", ...o }));
      return overtakeCache;
    }

    function eventsBetween(a, b) {
      const out = [];
      for (const e of fastestLapEvents()) if (e.t > a && e.t <= b) out.push(e);
      for (const e of overtakeEvents()) if (e.t > a && e.t <= b) out.push(e);
      for (let i = 1; i < wx.length; i++) {
        if (wx[i][0] > a && wx[i][0] <= b && wx[i][5] !== wx[i - 1][5]) out.push({ kind: "weather", t: wx[i][0], rain: !!wx[i][5] });
      }
      for (const r of rc) if (r[0] > a && r[0] <= b) out.push({ kind: "rc", t: r[0], category: r[1], flag: r[2], message: r[5] });
      for (const p of bundle.pits) if (p[0] > a && p[0] <= b) out.push({ kind: "pit", t: p[0], num: p[1], lap: p[2], duration: p[3] });
      return out.sort((x, y) => x.t - y.t);
    }

    /** Completed lap times for one driver up to time t: [[lap, seconds, pitOut]]. */
    function lapHistory(num, t) {
      const laps = lapBy.get(num) || [];
      return laps.filter((l) => l[3] != null && l[0] + l[3] <= t).map((l) => [l[2], l[3], l[4]]);
    }

    function stintsFor(num) {
      return (stintBy.get(num) || []).map((s) => ({ stint: s[1], compound: s[2], from: s[3], to: s[4], ageAtStart: s[5] }));
    }

    // ---------------------------------------------------- session types ----
    const sessionType = bundle.session.type || inferType(bundle.session.name);
    const isRace = sessionType === "Race";
    const isSprint = /sprint/i.test(bundle.session.name || "");
    const greens = rc.filter((r) => (r[2] || "").toUpperCase() === "GREEN" && r[3] !== "Driver").map((r) => r[0]);
    const chequers = rc.filter((r) => (r[2] || "").toUpperCase() === "CHEQUERED" && r[3] !== "Driver").map((r) => r[0]);
    const sessionStartT = greens.length ? greens[0] : raceStartT;
    const deletions = [];
    for (const r of rc) {
      const m = DELETED_RE.exec((r[5] || "").toUpperCase());
      if (m) deletions.push({ t: r[0], num: Number(m[1]), time: Number(m[2]) * 60 + Number(m[3]) });
    }
    const isDeleted = (num, dur, t) => deletions.some((d) => d.num === num && d.t <= t && Math.abs(d.time - dur) < 0.0015);

    /** Is the car out on a lap right now (as opposed to sitting in the garage)? */
    function onTrack(num, t) {
      const laps = lapBy.get(num) || [];
      const i = lastIndexLE(laps, t);
      if (i < 0) return false;
      const l = laps[i];
      return l[3] == null ? t - l[0] < 240 : t <= l[0] + l[3] + 2;
    }

    /** Completed, valid timed laps up to t: [{start, dur, lap}] (no out-laps, no deleted laps). */
    function validLaps(num, t) {
      return (lapBy.get(num) || []).filter((l) => l[3] != null && l[0] + l[3] <= t && !l[4] && !isDeleted(num, l[3], t))
        .map((l) => ({ start: l[0], dur: l[3], lap: l[2] }));
    }

    function lapsDone(num, t) {
      return (lapBy.get(num) || []).filter((l) => l[3] != null && l[0] + l[3] <= t).length;
    }

    /**
     * Qualifying at time t: Q1/Q2/Q3 split by the chequered flags, knockouts,
     * drop zone, deleted lap times. Works for Sprint Qualifying too.
     */
    function qualifyingAt(t) {
      const n = drivers.size;
      const elim = Math.max(0, Math.floor((n - 10) / 2));
      const done = chequers.filter((c) => c <= t).length;
      const segOf = (start) => Math.min(3, 1 + chequers.filter((c) => c < start).length);
      const best = new Map();
      for (const num of drivers.keys()) {
        const b = [null, null, null];
        for (const l of validLaps(num, t)) {
          const s = segOf(l.start) - 1;
          if (b[s] == null || l.dur < b[s]) b[s] = l.dur;
        }
        best.set(num, b);
      }
      let active = [...drivers.keys()];
      const prevRank = new Map(active.map((num) => [num, num])); // car number as final tiebreak
      const outs = [];
      for (let k = 1; k <= 2; k++) {
        if (done < k) break;
        const r = rankBy(active, (num) => best.get(num)[k - 1], (num) => prevRank.get(num));
        r.forEach((num, i) => prevRank.set(num, i));
        outs.unshift({ seg: k, nums: r.slice(r.length - elim) });
        active = r.slice(0, r.length - elim);
      }
      const segment = Math.min(3, done + 1);
      const finished = done >= 3;
      const lastGreen = greens.filter((g) => g <= t).pop();
      const lastCheq = chequers.filter((c) => c <= t).pop();
      const running = !finished && lastGreen != null && (lastCheq == null || lastGreen > lastCheq);
      const ranked = rankBy(active, (num) => best.get(num)[segment - 1], (num) => prevRank.get(num));
      const segBest = [0, 1, 2].map((s) => {
        const ts = [...best.values()].map((b) => b[s]).filter((x) => x != null);
        return ts.length ? Math.min(...ts) : null;
      });
      const pole = best.get(ranked[0]) ? best.get(ranked[0])[segment - 1] : null;
      const rows = [];
      const push = (num, out, danger) => {
        const base = driverRow(num, t);
        const b = best.get(num);
        rows.push({
          ...base, position: rows.length + 1, q: b, out, danger,
          gap: !out && b[segment - 1] != null && pole != null ? b[segment - 1] - pole : null,
          onTrack: onTrack(num, t), laps: lapsDone(num, t),
        });
      };
      ranked.forEach((num, i) => push(num, null, running && segment < 3 && i >= ranked.length - elim));
      for (const o of outs) for (const num of o.nums) push(num, o.seg, false);
      return { segment, finished, running, elim, rows, segBest, prefix: isSprint ? "SQ" : "Q" };
    }

    /** Practice at time t: ranked by best valid lap, plus long-run pace. */
    function practiceAt(t) {
      const info = new Map();
      for (const num of drivers.keys()) {
        const valid = validLaps(num, t);
        const best = valid.length ? Math.min(...valid.map((l) => l.dur)) : null;
        // Long runs: back-to-back laps (no stop in between), out-lap and in-lap removed.
        const laps = (lapBy.get(num) || []).filter((l) => l[3] != null && l[0] + l[3] <= t);
        let run = [], longRun = null;
        const flush = () => {
          const inner = run.slice(1, -1).filter((l) => !isDeleted(num, l[3], t));
          if (inner.length >= 5) {
            const avg = inner.reduce((s, l) => s + l[3], 0) / inner.length;
            if (!longRun || avg < longRun.avg) longRun = { avg, laps: inner.length };
          }
          run = [];
        };
        for (const l of laps) {
          const prev = run[run.length - 1];
          if (prev && (l[4] || l[0] - (prev[0] + prev[3]) > 2)) flush();
          run.push(l);
        }
        flush();
        info.set(num, { best, longRun });
      }
      const ranked = rankBy([...drivers.keys()], (num) => info.get(num).best, (num) => num);
      const p1 = info.get(ranked[0]).best;
      const rows = ranked.map((num, i) => {
        const base = driverRow(num, t);
        const { best, longRun } = info.get(num);
        return { ...base, position: i + 1, best, longRun, gap: best != null && p1 != null ? best - p1 : null,
          onTrack: onTrack(num, t), laps: lapsDone(num, t) };
      });
      return { rows };
    }

    /** Points if the session finished in the current order (race and sprint only). */
    function projectedPoints(s) {
      if (!isRace) return null;
      const table = isSprint ? SPRINT_POINTS : RACE_POINTS;
      const out = new Map();
      let p = 0;
      for (const r of s.rows) {
        if (r.retired) { out.set(r.num, 0); continue; }
        out.set(r.num, table[p] || 0);
        p++;
      }
      return out;
    }

    /**
     * Race trace: each car's cumulative time against a reference pace (the
     * leader's average lap), lap by lap. Red-flag stoppages are removed.
     */
    function raceTrace(t) {
      const reds = periods.filter((p) => p.type === "RED" && !p.ongoing && p.end <= t);
      const adj = (x) => x - reds.filter((p) => p.end <= x).reduce((s, p) => s + (p.end - p.start), 0);
      const ends = new Map();
      let maxLap = 0;
      for (const [num, laps] of lapBy) {
        const pts = [];
        for (const l of laps) {
          if (l[3] == null || l[0] + l[3] > t) continue;
          pts.push([l[2], adj(l[0] + l[3])]);
          maxLap = Math.max(maxLap, l[2]);
        }
        ends.set(num, pts);
      }
      if (!maxLap) return { maxLap: 0, series: [], periods: [], pits: [] };
      let leadEnd = Infinity;
      for (const pts of ends.values()) for (const [lap, e] of pts) if (lap === maxLap) leadEnd = Math.min(leadEnd, e);
      const ref = (leadEnd - raceStartT) / maxLap;
      const series = [...ends.entries()].map(([num, pts]) => {
        const d = drivers.get(num) || { code: String(num), color: "8a8f98", team: "" };
        return { num, code: d.code, color: d.color, team: d.team,
          points: [[0, 0], ...pts.map(([lap, e]) => [lap, e - raceStartT - lap * ref])] };
      });
      return {
        maxLap, ref, series,
        periods: periods.filter((p) => p.start <= t).map((p) => ({ ...p, endLap: p.end > t ? lapAt(t) : p.endLap })),
        pits: bundle.pits.filter((p) => p[0] <= t).map((p) => ({ num: p[1], lap: p[2] })),
      };
    }

    /** Starting grid: for a race, the order cars lined up in; for qualifying, the provisional grid now. */
    function grid(t) {
      if (sessionType === "Qualifying") {
        return { provisional: !qualifyingAt(t).finished, fromQualifying: true, rows: qualifyingAt(t).rows };
      }
      if (!isRace) return null;
      const rows = [...drivers.keys()].map((num) => driverRow(num, raceStartT - 1))
        .sort((a, b) => (a.gridPos ?? 99) - (b.gridPos ?? 99));
      rows.forEach((r, i) => { r.position = i + 1; });
      return { provisional: false, fromQualifying: false, rows };
    }

    /**
     * Where every car is at time t, linearly interpolated between samples.
     * `stale` marks cars with no fresh sample (stopped, retired, or data gap).
     */
    function carPositions(t) {
      const out = [];
      for (const [num, locs] of locBy) {
        let i = lastIndexLE(locs, t);
        if (i < 0) i = 0;
        const a = locs[i], b = locs[i + 1];
        let x = a[2], y = a[3];
        if (b && b[0] - a[0] <= 8 && t > a[0]) {
          const k = (t - a[0]) / (b[0] - a[0]);
          x = a[2] + (b[2] - a[2]) * k;
          y = a[3] + (b[3] - a[3]) * k;
        }
        out.push({ num, x, y, stale: t - a[0] > 20 });
      }
      return out;
    }

    return {
      session: bundle.session, source: bundle.source, t0: bundle.t0,
      drivers: [...drivers.values()], startT, endT, raceStartT, track,
      hasLocations: locBy.size > 0, periods, incidents, lapStarts, lapAt,
      stateAt, eventsBetween, lapHistory, stintsFor, carPositions,
      sessionType, isRace, isSprint, sessionStartT, championship: bundle.championship || null,
      qualifyingAt, practiceAt, projectedPoints, raceTrace, grid, onTrack,
      hasWeather: wx.length > 0, weatherAt, weatherSeries, weatherSummary,
      tyreModel, pitLoss, pitWindow, undercut, headToHead, overtakes, fastestLapEvents, fastestLapAt,
    };
  }

  /** Expand packed car locations (backend/packing.py, "loc-delta-1") back to [t, car, x, y] rows. */
  function unpackLocations(loc) {
    if (!loc || Array.isArray(loc) || loc.format !== "loc-delta-1") return Array.isArray(loc) ? loc : [];
    const rows = [];
    for (const [num, f] of Object.entries(loc.cars || {})) {
      const n = Number(num);
      let t = f[0], x = f[1], y = f[2];
      rows.push([t / 10, n, x, y]);
      for (let i = 3; i + 2 < f.length; i += 3) { t += f[i]; x += f[i + 1]; y += f[i + 2]; rows.push([t / 10, n, x, y]); }
    }
    rows.sort((a, c) => a[0] - c[0] || a[1] - c[1]);
    return rows;
  }

  return { create, trackStatus, lastIndexLE, periodsFrom, projectChampionship, inferType, unpackLocations, RACE_POINTS, SPRINT_POINTS };
});
