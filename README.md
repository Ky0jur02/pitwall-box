# 🏁 PitWall Box

[![tests](https://github.com/YOUR-USERNAME/pitwall-box/actions/workflows/tests.yml/badge.svg)](https://github.com/YOUR-USERNAME/pitwall-box/actions/workflows/tests.yml)
![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-vanilla-F7DF1E?logo=javascript&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-cache-003B57?logo=sqlite&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-green)

**A Formula 1 pit wall in the browser.** Follow the 2026 season, replay any session with every car moving on the track map, or follow a race live, with real timing data, a tyre-wear model that predicts the best lap to pit, live championship projections, weather, overtakes and pit stops.

**[▶ Live demo](https://YOUR-USERNAME.github.io/pitwall-box/)** · built solo by Rasheed Kenji T. Mallari (Computer Engineering, NU Fairview)

![PitWall Box demo](docs/media/demo.gif)

> Unofficial fan project, not associated with Formula 1, the FIA or any team. Data: [OpenF1](https://openf1.org) and [Jolpica-F1](https://github.com/jolpica/jolpica-f1).

---

## What it does

| | |
|---|---|
| **2026 Season home** | Countdown to the next race, title leaders (with "mathematically decided" detection), the calendar with every winner and race weather, an interactive points chart (hover, toggle drivers, gap-to-leader mode), standings and season pit-stop rankings. |
| **Every session** | FP1–FP3, Sprint Qualifying, Sprint, Qualifying and Race, each with its own timing screen: race gaps and projected points, Q1/Q2/Q3 knockouts with the drop zone, practice long-run pace. |
| **Track Map** | The circuit traced from the GPS of the fastest lap, with broadcast-style **Sector 1 / 2 / 3** colours. The sector boundaries come from that lap's official sector times. There's a chequered start/finish line and every car moves smoothly; zoom, pan and follow a driver. The track turns yellow under SC/VSC and red under a red flag, and shows a wind compass. |
| **Live race events** | During a replay or live session, pop-ups announce each new **fastest lap** (driver, time, lap, and whose time it beat) and each **overtake**. The overtaking car pulses on the map, and a fastest-lap box on the map keeps the current holder. |
| **Tyres & strategy** | A fuel-corrected tyre-wear model per compound, a **pit-window predictor** (best lap to stop and which tyre) and **undercut alerts**. [How it works ↓](#the-tyre-model) |
| **Head-to-head** | Any two drivers: gap after every lap, lap-time difference bars, typical pace difference. |
| **Overtakes** | Every on-track pass (pit-stop shuffles excluded), with a ▶ Replay button that jumps to it on the map. |
| **Weather** | Live track/air temperature, humidity, wind and rain in the header, a session weather chart, rain alerts, and wet/dry tags on the calendar. |
| **Championship** | Standings projected live ("if it finished like this"), title-fight maths, clinch detection, and an auto-update toggle for live sessions. |
| **Live mode** | Follow a session as it happens, or replay any past session as if it were live at 1×–60×. |
| **Teams & drivers** | A Teams page in championship order with official 2026 entrant names and logos, and a **profile for every driver**: headshot, season stats, results by round, and a points-through-the-season chart against their teammate. |
| **Incidents & grid** | SC / VSC / red-flag periods, steward decisions, the race-control feed, and the starting grid from qualifying. |
| **Light & dark themes**, keyboard shortcuts, alerts with sound, a phone and tablet layout, and an `.ics` calendar export. | |

| Season home | Tyres & strategy |
|---|---|
| ![Season home](docs/media/season-home.png) | ![Tyres and strategy](docs/media/tyres-strategy.png) |
| **Championship projection** | **Head-to-head** |
| ![Championship](docs/media/championship.png) | ![Head-to-head](docs/media/head-to-head.png) |
| **Timing** | **Track map (dark theme)** |
| ![Timing](docs/media/timing.png) | ![Track map](docs/media/track-map-dark.png) |

## Run it

Requires Python 3.10+.

```bash
python -m venv .venv
.venv\Scripts\activate             # macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
uvicorn backend.main:app --reload
```

Open **http://localhost:8000**. It opens on the 2026 season; click a round, then a session.

### Download the whole season (no more waiting)

Each session is downloaded the first time you open it, then saved. To download everything ahead of time, click **⬇ Download whole season** on the home screen, or run:

```bash
python tools/prefetch.py                        # every finished session
python tools/prefetch.py --only race qualifying
python tools/prefetch.py --no-map               # timing only: about 2x faster, no Track Map
```

It can be stopped and resumed at any time. The free OpenF1 tier allows about 30 requests a minute, so the first full download takes a while; after that everything is instant.

### Live sessions

Historical data is free. During a session, OpenF1 serves live data only to Sponsor accounts. Set `OPENF1_USERNAME` and `OPENF1_PASSWORD` before starting. **Simulate live** runs any past session through the same live pipeline for free.

## Publish a public link

**Automatic (recommended):** push the repo to GitHub, set **Settings → Pages → Source: GitHub Actions**, then run **Actions → deploy-site → Run workflow**. GitHub downloads the real season, builds the site, and publishes it at `https://YOUR-USERNAME.github.io/pitwall-box/`. It rebuilds every Monday after race weekends.

**Live server:** `render.yaml` deploys the Python backend to Render's free plan, with live mode included.

Step-by-step instructions, settings and troubleshooting are in **[docs/DEPLOY.md](docs/DEPLOY.md)**.

## Architecture

```
 OpenF1 (timing, GPS, weather)      Jolpica-F1 (results, standings, calendar)
        │  rate-limited, retried, cached          │
        ▼                                          ▼
┌───────────────────────── Python bridge (FastAPI) ─────────────────────────┐
│ openf1_client.py   HTTP + SQLite cache, 429 back-off, chunked GPS download │
│ bundler.py         9 endpoints → one compact "replay bundle" per session   │
│ jolpica.py         season summary, standings, round + races remaining     │
│ season.py          rounds ↔ OpenF1 sessions, colours, weather, pit stops  │
│ packing.py         delta-encodes car GPS so session files are ~2x smaller │
│ live.py            background poller → rebuild → cursor-based deltas      │
│ prefetch.py        resumable whole-season download                        │
│ main.py            REST API + serves the frontend                          │
└────────────────────────────────────────────────────────────────────────────┘
        │  JSON bundles (or static files on GitHub Pages)
        ▼
┌──────────────────────────── Browser (vanilla JS) ──────────────────────────┐
│ engine.js   pure logic, unit-tested in Node: race state at any time t      │
│             (binary search), qualifying knockouts, tyre model, pit window, │
│             overtakes, head-to-head, championship projection, weather      │
│ app.js      rendering (SVG charts, track map), playback + live loop, alerts│
└────────────────────────────────────────────────────────────────────────────┘
```

## The tyre model

1. **Clean laps only:** no pit in/out laps, no SC/VSC/red-flag laps, no deleted laps, no lap 1, and nothing slower than 107% of that driver's best.
2. **Fuel correction:** every lap time gets `+ 0.035 s × lap number` (the car gets lighter as fuel burns), so what's left is tyre wear.
3. **Driver pace removed:** each driver's median offset from the field is subtracted, so fast cars don't skew the result.
4. **A least-squares line per compound** gives the wear rate (seconds lost per lap of tyre age) and the fresh-tyre pace.
5. **Pit window:** the measured pit-stop loss (in-lap + out-lap minus two normal laps) plus every possible stop lap and next compound. It picks the fastest total time to the finish and respects the two-compound rule.

**Validation:** on the simulated race, whose true values are known, the model recovers the wear rates closely, and the test suite checks this:

| | True | Model |
|---|---|---|
| Soft wear | 0.085 s/lap | 0.079 s/lap |
| Medium wear | 0.050 s/lap | 0.045 s/lap |
| Hard wear | 0.032 s/lap | 0.032 s/lap |
| Pit-stop loss | ~22.9 s | 22.8 s |

## Tests

```bash
python -m unittest discover tests     # bridge: bundler, caching, rate limiting, live deltas, Jolpica, season, prefetch, site build
node --test tests/*.test.js           # engine: flags, qualifying, tyre model accuracy, pit window, overtakes, head-to-head, weather
```

They also run on every push via GitHub Actions. The live-mode test streams a whole race through the live pipeline, merges every update the way the browser does, and checks the result matches building the race in one go.

## Performance notes

- **Session files are packed before sending.** Car positions are about 95% of a session file. They are stored per car as small integer deltas, which halves the file size, and gzip on top makes it about 7x smaller on the wire than plain JSON. The browser unpacks them on load, and the Python and JavaScript sides are tested to agree to within 0.1 s.
- **No re-encoding.** Session files are serialised once with `json.dumps` instead of passing through FastAPI's per-value encoder, which is slow on multi-MB responses.
- **Binary search for every lookup.** The replay engine finds the state at any moment in O(log n), so scrubbing a two-hour race is instant. Playback redraws 5 times a second and drops to once a second when paused.
- **Images are cached** by the browser for a day (logos and headshots).

## Team logos

The 11 teams on the 2026 grid have logos in `frontend/logos/` (`mercedes.png`, `ferrari.png`, `red-bull-racing.png`, `mclaren.png`, `racing-bulls.png`, `alpine.png`, `haas.png`, `audi.png`, `williams.png`, `aston-martin.png`, `cadillac.png`). `logos.json` points other names for the same team at the right file (for example "RB F1 Team" → Racing Bulls, "Kick Sauber" → Audi). To swap in a sharper logo, replace the file with one of the same name and restart. Teams without a logo file show their colour instead.

## Driver headshots

Round headshots of the 22 drivers on the 2026 grid are in `frontend/drivers/` (`VER.jpg`, `NOR.jpg`, … named by the three-letter code). They appear in Driver Focus, the teammate and head-to-head comparisons, the Teams page, the championship leader card and race podiums. A driver without a file simply shows no photo.

## Calendar export

The season page can save the next weekend, or every remaining race, as an `.ics` file. Open it to add the sessions to Google, Apple or Outlook Calendar, with a reminder 30 minutes before each one.

## Credits

- Timing, telemetry, car positions, weather and team colours: [OpenF1](https://openf1.org) (unofficial, community-run).
- Results, standings and calendar: [Jolpica-F1](https://github.com/jolpica/jolpica-f1) (Ergast-compatible).
- F1, FORMULA 1 and related marks are trademarks of Formula One Licensing B.V. Team names and logos belong to their respective teams and are used for identification only, in a non-commercial fan project. Driver portraits are official Formula 1 photography (formula1.com) and remain the property of their owners.

## Built with

Python · FastAPI · SQLite · vanilla JavaScript · SVG · HTML/CSS · Web Audio · GitHub Actions. Code: MIT license.
