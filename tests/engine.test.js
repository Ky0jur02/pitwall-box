// Replay engine tests:  node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const E = require("../frontend/js/engine.js");

const root = path.join(__dirname, "..");
const demo = JSON.parse(execFileSync("python3", ["-c",
  "import json; from backend.demo_race import simulate; print(json.dumps(simulate()))"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString());

const rc = (t, category, flag, scope, sector, message) => [t, category, flag, scope, sector, message, null];

test("lastIndexLE finds the last row at or before t", () => {
  const rows = [[0], [5], [10]];
  assert.equal(E.lastIndexLE(rows, -1), -1);
  assert.equal(E.lastIndexLE(rows, 5), 1);
  assert.equal(E.lastIndexLE(rows, 99), 2);
});

test("track status: sector yellows, safety car, red, green, chequered", () => {
  const msgs = [
    rc(0, "Flag", "GREEN", "Track", null, "GREEN LIGHT"),
    rc(10, "Flag", "YELLOW", "Sector", 2, "YELLOW S2"),
    rc(20, "Flag", "DOUBLE YELLOW", "Sector", 5, "DY S5"),
    rc(30, "Flag", "CLEAR", "Sector", 5, "CLEAR S5"),
    rc(40, "SafetyCar", null, null, null, "SAFETY CAR DEPLOYED"),
    rc(50, "SafetyCar", null, null, null, "SAFETY CAR IN THIS LAP"),
    rc(60, "Flag", "GREEN", "Track", null, "TRACK CLEAR"),
    rc(70, "Flag", "RED", "Track", null, "RED FLAG"),
    rc(75, "Flag", "BLUE", "Driver", null, "BLUE FLAG CAR 4"),
    rc(80, "Flag", "GREEN", "Track", null, "RESTART"),
    rc(90, "Flag", "CHEQUERED", "Track", null, "CHEQUERED FLAG"),
  ];
  const at = (t) => E.trackStatus(msgs, t).status;
  assert.equal(E.trackStatus([], 0).status, "PRE");
  assert.equal(at(5), "GREEN");
  assert.equal(at(15), "YELLOW");
  assert.equal(at(25), "DOUBLE_YELLOW");
  assert.equal(at(35), "YELLOW");
  assert.deepEqual(E.trackStatus(msgs, 35).yellowSectors, [{ sector: 2, flag: "YELLOW" }]);
  assert.equal(at(45), "SC");
  assert.equal(at(55), "SC_ENDING");
  assert.equal(at(65), "GREEN");
  assert.equal(at(76), "RED");
  assert.equal(at(85), "GREEN");
  assert.equal(at(95), "CHEQUERED");
});

test("demo race: leaderboard is a valid ordering at every minute", () => {
  const eng = E.create(demo);
  for (let t = eng.startT; t <= eng.endT; t += 60) {
    const s = eng.stateAt(t);
    assert.equal(s.rows.length, 20);
    assert.deepEqual(s.rows.map((r) => r.position), Array.from({ length: 20 }, (_, i) => i + 1));
    assert.ok(s.lap >= 0 && s.lap <= s.totalLaps);
  }
});

test("demo race: end state is chequered, 19 finishers, crashed car is out", () => {
  const eng = E.create(demo);
  const s = eng.stateAt(eng.endT);
  assert.equal(s.track.status, "CHEQUERED");
  assert.equal(s.lap, 30);
  const out = s.rows.filter((r) => r.retired).map((r) => r.code);
  assert.deepEqual(out, ["HOL"]);
  assert.equal(s.rows[19].code, "HOL");
  assert.ok(s.rows.filter((r) => !r.retired).every((r) => r.finished && r.pitCount === 1));
  assert.ok(s.fastest && s.fastest.time > 80 && s.fastest.time < 100);
});

test("neutralisation periods: VSC, SC and red flag with lap ranges", () => {
  const eng = E.create(demo);
  assert.deepEqual(eng.periods.map((p) => [p.type, p.startLap, p.endLap]),
    [["VSC", 9, 10], ["SC", 15, 19], ["RED", 23, 23]]);
  const red = eng.periods.find((p) => p.type === "RED");
  assert.ok(red.end - red.start > 500, "red flag lasts the stoppage");
  assert.equal(eng.stateAt(red.start + 60).track.status, "RED");
  // Nobody is called "out" while every car is parked under the red flag.
  assert.ok(eng.stateAt(red.start + 400).rows.every((r) => !r.retired));
});

test("periodsFrom closes an open period at endT and marks it ongoing", () => {
  const p = E.periodsFrom([rc(10, "SafetyCar", null, null, null, "SAFETY CAR DEPLOYED")], 99);
  assert.deepEqual(p, [{ type: "SC", start: 10, end: 99, ongoing: true }]);
});

test("incidents list classifies penalties, stoppages and collisions", () => {
  const types = new Set(E.create(demo).incidents.map((i) => i.type));
  for (const t of ["vsc", "sc", "red", "penalty", "stopped", "incident"]) assert.ok(types.has(t), t);
});

test("track map: every car has a position, interpolated between samples", () => {
  const eng = E.create(demo);
  assert.ok(eng.track && eng.hasLocations);
  const t = 1000.75; // between 1.5 s samples
  const cars = eng.carPositions(t);
  assert.equal(cars.length, 20);
  const num = cars[0].num;
  const locs = demo.locations.filter((l) => l[1] === num);
  const i = E.lastIndexLE(locs, t);
  const [a, b] = [locs[i], locs[i + 1]];
  const k = (t - a[0]) / (b[0] - a[0]);
  assert.ok(Math.abs(cars[0].x - (a[2] + (b[2] - a[2]) * k)) < 1e-6);
});

test("bundles without location data still work (no map)", () => {
  const { locations, track, ...rest } = demo;
  const eng = E.create(rest);
  assert.equal(eng.track, null);
  assert.equal(eng.hasLocations, false);
  assert.deepEqual(eng.carPositions(100), []);
});

test("demo race: safety car period is detected and alerts fire once", () => {
  const eng = E.create(demo);
  const deployed = demo.race_control.find((r) => r[5] === "SAFETY CAR DEPLOYED")[0];
  assert.equal(eng.stateAt(deployed + 1).track.status, "SC");
  const evs = eng.eventsBetween(deployed - 1, deployed);
  assert.equal(evs.filter((e) => e.message === "SAFETY CAR DEPLOYED").length, 1);
});

test("tyre age counts up within a stint", () => {
  const eng = E.create(demo);
  const num = demo.drivers[0].num;
  const laps = demo.laps.filter((l) => l[1] === num);
  const a = eng.stateAt(laps[2][0] + 1).rows.find((r) => r.num === num);
  const b = eng.stateAt(laps[4][0] + 1).rows.find((r) => r.num === num);
  assert.equal(a.compound, b.compound);
  assert.equal(b.tyreAge - a.tyreAge, 2);
});

test("rejects unknown bundle versions", () => {
  assert.throws(() => E.create({ version: 2 }));
});

// ---------------------------------------------------------------- weekend ----
const weekend = JSON.parse(execFileSync("python3", ["-c",
  "import json; from backend.demo_weekend import simulate_weekend; print(json.dumps(simulate_weekend()))"],
{ cwd: root, maxBuffer: 256 * 1024 * 1024 }).toString());
const [fpB, qB, raceB] = weekend.map((w) => w.bundle);

test("session types are detected", () => {
  assert.equal(E.create(fpB).sessionType, "Practice");
  assert.equal(E.create(qB).sessionType, "Qualifying");
  assert.equal(E.create(raceB).sessionType, "Race");
  assert.equal(E.inferType("Sprint Qualifying"), "Qualifying");
  assert.equal(E.inferType("Practice 3"), "Practice");
});

test("qualifying: knockouts, drop zone and final grid", () => {
  const q = E.create(qB);
  const fin = q.qualifyingAt(q.endT);
  assert.ok(fin.finished);
  assert.equal(fin.rows.filter((r) => r.out === 1).length, 5);
  assert.equal(fin.rows.filter((r) => r.out === 2).length, 5);
  assert.deepEqual(fin.rows.slice(15).map((r) => r.out), [1, 1, 1, 1, 1]);
  assert.ok(fin.rows.slice(0, 10).every((r) => r.q[2] != null), "all Q3 cars set a Q3 time");
  // During Q1 the bottom five are in the drop zone.
  const midQ1 = q.sessionStartT + 600;
  const s = q.qualifyingAt(midQ1);
  assert.equal(s.segment, 1);
  assert.ok(s.running);
  assert.equal(s.rows.filter((r) => r.danger).length, 5);
  assert.ok(s.rows.slice(-5).every((r) => r.danger));
});

test("qualifying: a deleted lap time does not count", () => {
  const q = E.create(qB);
  const msg = qB.race_control.find((r) => /DELETED/.test(r[5]));
  const m = /CAR (\d+).*TIME (\d+):(\d+\.\d+)/.exec(msg[5]);
  const num = Number(m[1]), time = Number(m[2]) * 60 + Number(m[3]);
  const before = q.qualifyingAt(msg[0] - 1).rows.find((r) => r.num === num);
  const after = q.qualifyingAt(msg[0] + 1).rows.find((r) => r.num === num);
  assert.ok(Math.abs(before.q[0] - time) < 1e-6, "time counted before the stewards deleted it");
  assert.ok(after.q[0] == null || after.q[0] > time, "and not after");
});

test("race grid equals the qualifying result", () => {
  const qGrid = E.create(qB).grid(Infinity).rows.map((r) => r.code);
  const rGrid = E.create(raceB).grid(0).rows.map((r) => r.code);
  assert.deepEqual(rGrid, qGrid);
  assert.equal(E.create(fpB).grid(0), null);
});

test("practice: ranked by best valid lap, long runs found", () => {
  const p = E.create(fpB).practiceAt(Infinity);
  const bests = p.rows.map((r) => r.best);
  assert.deepEqual(bests, [...bests].sort((a, b) => a - b));
  assert.ok(p.rows.filter((r) => r.longRun && r.longRun.laps >= 5).length >= 15);
});

test("projected points: race table, retired cars score nothing", () => {
  const eng = E.create(raceB);
  const s = eng.stateAt(eng.endT);
  const pts = eng.projectedPoints(s);
  const running = s.rows.filter((r) => !r.retired);
  assert.equal(pts.get(running[0].num), 25);
  assert.equal(pts.get(running[9].num), 1);
  assert.equal(pts.get(running[10].num), 0);
  assert.equal([...pts.values()].reduce((a, b) => a + b, 0), 101);
  assert.equal(E.create(qB).projectedPoints(s), null);
});

test("championship projection: points add up, contenders and clinch logic", () => {
  const eng = E.create(raceB);
  const s = eng.stateAt(eng.endT);
  const pc = E.projectChampionship(raceB.championship, eng.projectedPoints(s), eng.drivers);
  const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);
  assert.equal(sum(pc.drivers, "after") - sum(pc.drivers, "before"), 101);
  assert.equal(sum(pc.constructors, "after") - sum(pc.constructors, "before"), 101);
  assert.equal(pc.maxRemaining.driver, 2 * 25 + 8);
  assert.ok(pc.contenders.drivers.every((d) => d.after + 58 >= pc.drivers[0].after));
  // A huge lead with nothing left to race = clinched.
  const decided = { ...raceB.championship, remaining: { races: 0, sprints: 0 } };
  assert.equal(E.projectChampionship(decided, null, eng.drivers).clinched.driver, true);
});

test("race trace: one line per car, leader ends at zero", () => {
  const eng = E.create(raceB);
  const tr = eng.raceTrace(eng.endT);
  assert.equal(tr.maxLap, 30);
  const winner = eng.stateAt(eng.endT).rows[0].num;
  const last = tr.series.find((x) => x.num === winner).points.at(-1);
  assert.equal(last[0], 30);
  assert.ok(Math.abs(last[1]) < 1e-6);
});

test("title decided before a race must count that race's points as still available", () => {
  // 73-point lead, this race (25) + 2 more (50) + a sprint (8) = 83 still to win before the race starts.
  const champ = { drivers: [
      { id: "a", code: "AAA", number: 1, name: "A", constructor_id: "x", constructor: "X", points: 303, wins: 5 },
      { id: "b", code: "BBB", number: 2, name: "B", constructor_id: "y", constructor: "Y", points: 230, wins: 2 }],
    constructors: [], remaining: { races: 2, sprints: 1 } };
  const afterView = E.projectChampionship(champ, null, []);
  assert.equal(afterView.clinched.driver, true);           // ignoring this race: wrongly "decided"
  const beforeView = E.projectChampionship({ ...champ, remaining: { races: 3, sprints: 1 } }, null, []);
  assert.equal(beforeView.clinched.driver, false);         // counting it: still open going in
});

// ---------------------------------------------------- analysis features ----
test("tyre model recovers the simulator's true wear rates", () => {
  const eng = E.create(raceB);
  const m = eng.tyreModel(eng.endT).compounds;
  // simulator truth: SOFT 0.085, MEDIUM 0.050, HARD 0.032 s/lap
  const truth = { SOFT: 0.085, MEDIUM: 0.05, HARD: 0.032 };
  for (const [c, deg] of Object.entries(truth)) if (m[c]) assert.ok(Math.abs(m[c].deg - deg) < 0.02, `${c}: ${m[c].deg}`);
  assert.ok(Object.keys(m).length >= 2);
  const loss = eng.pitLoss(eng.endT);
  assert.ok(loss.seconds > 15 && loss.seconds < 30, `pit loss ${loss.seconds}`);
});

test("pit window: recommends a legal stop and a window around it", () => {
  const eng = E.create(raceB);
  const t = eng.lapStarts[8] + 20;
  const r = eng.stateAt(t).rows[0];
  const pw = eng.pitWindow(r.num, t);
  assert.ok(pw && pw.recommended, "has a recommendation");
  assert.ok(pw.recommended.window[0] <= pw.recommended.stopLap && pw.recommended.stopLap <= pw.recommended.window[1]);
  assert.ok(pw.recommended.satisfiesRule || pw.noStopAllowed);
  assert.equal(pw.noStopAllowed, false, "one compound used so far: a stop is mandatory");
});

test("overtakes: none on lap 1, none involving a car on its in- or out-lap", () => {
  const eng = E.create(raceB);
  const list = eng.overtakes(eng.endT);
  assert.ok(list.length > 5);
  const pitLap = new Map(raceB.pits.map((p) => [p[1], p[2]]));
  for (const o of list) {
    assert.ok(o.lap >= 2);
    for (const n of [o.by, o.passed]) assert.ok(![pitLap.get(n), pitLap.get(n) + 1].includes(o.lap), `pit lap pass ${o.byCode}>${o.passedCode} L${o.lap}`);
  }
});

test("head-to-head: gap sign matches the timing order at the finish", () => {
  const eng = E.create(raceB);
  const s = eng.stateAt(eng.endT);
  const [p1, p2] = s.rows;
  const h = eng.headToHead(p1.num, p2.num, eng.endT);
  assert.ok(h.gap.at(-1)[1] < 0, "P1 finished ahead of P2");
  assert.ok(h.delta.length > 5);
});

test("weather: rain alerts fire when it starts and stops", () => {
  const eng = E.create(raceB);
  assert.ok(eng.hasWeather);
  const evs = eng.eventsBetween(-1, eng.endT).filter((e) => e.kind === "weather");
  assert.deepEqual(evs.map((e) => e.rain), [true, false]);
  assert.equal(eng.weatherSummary().wet, true);
});

test("packed car locations unpack to the same rows Python wrote (lossless to 0.1 s)", () => {
  const packed = JSON.parse(execFileSync("python3", ["-c",
    "import json; from backend.demo_race import simulate; from backend.packing import pack_locations; print(json.dumps(pack_locations(simulate())['locations']))"],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString());
  assert.equal(packed.format, "loc-delta-1");
  const rows = E.unpackLocations(packed);
  const orig = demo.locations.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  assert.equal(rows.length, orig.length);
  for (let i = 0; i < orig.length; i += 97) {
    assert.ok(Math.abs(rows[i][0] - orig[i][0]) <= 0.051, `time row ${i}`);
    assert.equal(rows[i][1], orig[i][1]);
    assert.ok(Math.abs(rows[i][2] - orig[i][2]) <= 0.5 && Math.abs(rows[i][3] - orig[i][3]) <= 0.5, `xy row ${i}`);
  }
  // old (unpacked) files and missing data still work
  assert.equal(E.unpackLocations(orig), orig);
  assert.deepEqual(E.unpackLocations(undefined), []);
});

test("fastest lap progression: each event beats the previous one, in time order", () => {
  const race = E.create(demo);
  const ev = race.fastestLapEvents();
  assert.ok(ev.length >= 1);
  for (let i = 1; i < ev.length; i++) {
    assert.ok(ev[i].t >= ev[i - 1].t, "chronological");
    assert.ok(ev[i].time < ev[i - 1].time, "strictly faster");
    assert.equal(ev[i].prev.time, ev[i - 1].time);
  }
  assert.equal(ev[0].prev, null);
  // the last one is the fastest completed lap of the race (lap 2 onwards)
  const all = demo.laps.filter((l) => l[3] && l[2] >= 2).map((l) => l[3]);
  assert.equal(ev.at(-1).time, Math.min(...all));
  assert.equal(race.fastestLapAt(ev[0].t - 1), null);
  assert.equal(race.fastestLapAt(ev.at(-1).t + 1).time, ev.at(-1).time);
});

test("overtakes and fastest laps are delivered as playback events", () => {
  const race = E.create(demo);
  const all = race.eventsBetween(-1, race.endT + 1);
  const ov = all.filter((e) => e.kind === "overtake");
  assert.equal(ov.length, race.overtakes(Infinity).length);
  assert.equal(all.filter((e) => e.kind === "fastest").length, race.fastestLapEvents().length);
  for (let i = 1; i < all.length; i++) assert.ok(all[i].t >= all[i - 1].t);
  // a window only returns what happened inside it
  const o = ov[0];
  assert.ok(race.eventsBetween(o.t - 0.01, o.t).some((e) => e.kind === "overtake" && e.by === o.by));
  assert.ok(!race.eventsBetween(o.t, o.t + 0.001).some((e) => e === o));
});
