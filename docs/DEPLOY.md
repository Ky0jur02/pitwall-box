# Deploying PitWall Box

PitWall Box can go online in two ways. Most people want **option A**.

| | A. GitHub Pages (static) | B. Render (live server) |
|---|---|---|
| URL | `https://YOUR-USERNAME.github.io/pitwall-box/` | `https://pitwall-box.onrender.com` (name may vary) |
| Cost | Free | Free plan |
| Always on | Yes, opens instantly | Sleeps after 15 min idle; first visit takes ~1 min |
| Data | Real 2026 data, rebuilt every Monday | Downloads sessions on demand |
| Replays, track map, standings, teams, profiles | ✅ | ✅ |
| Live mode, "Download all" | – (no server) | Live mode ✅, "Download all" off for visitors |

---

## A. GitHub Pages: a public site rebuilt automatically

GitHub's servers download the real season and publish the site. Your laptop doesn't need to be on.

### 1. Put the project on GitHub (once)

In VS Code's terminal, inside the project folder (the one with `backend`, `frontend` and `README.md`):

```powershell
git init
git add .
git commit -m "PitWall Box"
git branch -M main
```

On github.com, click **New repository**, name it `pitwall-box`, leave it **Public** and **don't** add a README. Then:

```powershell
git remote add origin https://github.com/YOUR-USERNAME/pitwall-box.git
git push -u origin main
```

`.gitignore` already keeps your downloads (`data/*.sqlite3`), virtual environment and `.env` out of the repo.

### 2. Turn on Pages (once)

Repo → **Settings → Pages → Build and deployment → Source: GitHub Actions**.

### 3. Build and publish

Repo → **Actions → deploy-site → Run workflow**. Pick a scope:

- **race and qualifying** (default): smaller and faster. The first run takes about an hour.
- **every session**: adds practice and sprint qualifying too. The first run takes about two hours.

When the run turns green, the site is live at **`https://YOUR-USERNAME.github.io/pitwall-box/`**. The link also appears on the run's summary page.

After that, the workflow re-runs every Monday at 12:17 Manila time. It only downloads new sessions, so later runs take minutes. You can also press **Run workflow** any time.

### Optional: OpenF1 Sponsor account

If you have one, add it under repo → **Settings → Secrets and variables → Actions → New repository secret**: `OPENF1_USERNAME` and `OPENF1_PASSWORD`. Downloads get faster. Finished sessions don't need it. Secrets never appear in the code or the logs.

### Troubleshooting

- **The run failed at "Download finished sessions".** OpenF1 was busy. Press **Run workflow** again: it resumes where it stopped, because downloads are saved between runs.
- **404 after a green run.** Check that Pages' Source is **GitHub Actions** (step 2), then wait a minute.
- **Old data.** Run the workflow by hand, or wait for Monday's run.

### Manual alternative (from your laptop)

```powershell
py tools/prefetch.py --only race qualifying
py tools/build_site.py
pip install ghp-import
ghp-import -n -p -f dist/site
```

Then set **Settings → Pages → Source: Deploy from a branch → gh-pages**.

---

## B. Render: the live server

This runs the real Python backend online, so live mode works for visitors too.

1. Push the project to GitHub (step A1).
2. On [render.com](https://render.com), sign in with GitHub, then click **New → Blueprint** and pick the `pitwall-box` repo. Render reads `render.yaml` and creates the web service.
3. Optionally, set `OPENF1_USERNAME` and `OPENF1_PASSWORD` when Render asks for them, or later under **Environment**.
4. Click **Apply**. When the deploy finishes, the URL is shown at the top of the service page. `https://…onrender.com/api/health` should answer `{"ok": true, …}`.

Notes:
- `PITWALL_PUBLIC=1` is set, so visitors can't start the whole-season download, which would use up the shared OpenF1 rate limit. Replays still download single sessions on demand.
- The free plan's disk resets on restart, so sessions are downloaded again after a restart. A paid plan with a persistent disk keeps them. Set `PITWALL_DATA_DIR` to the disk's mount path.
- Any host that runs a `Procfile` (Railway, Heroku and similar) works the same way.

---

## Settings (environment variables)

All settings are optional. Locally, copy `.env.example` to `.env` (it's ignored by git). Online, set them in GitHub Secrets or Render's **Environment** tab.

| Variable | Default | What it does |
|---|---|---|
| `PITWALL_SEASON` | `2026` | Season on the home screen |
| `PITWALL_PUBLIC` | off | `1` on a public server: disables the whole-season download for visitors |
| `OPENF1_USERNAME`, `OPENF1_PASSWORD` | – | Optional OpenF1 Sponsor account |
| `PITWALL_DATA_DIR` | `./data` | Where downloads are saved |
| `PITWALL_REQUEST_GAP` | `2.1` | Seconds between OpenF1 requests (free tier limit) |

## Checking a build before publishing

```powershell
py -m unittest discover tests              # backend tests
node --test tests/*.test.js                # replay engine tests (needs Node.js)
py tools/build_site.py
py -m http.server 8080 --directory dist/site   # open http://localhost:8080
```
