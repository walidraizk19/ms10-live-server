# MS10 Live server

Backend for the MS10 Live football app (website + APK).

## What it does

- `GET /api/news?cat=all|transfers|clubs|managers|tournaments|egypt` — Arabic football news, aggregated from Google News RSS (cached 10 min).
- `GET /api/egypt/live` — Egyptian Premier League live matches via API-Football (cached 3 min to protect the 100 req/day free quota).
- `GET /api/egypt/fixtures?date=YYYY-MM-DD` — Egyptian league fixtures by date (cached 30 min).
- `GET /api/egypt/standings` — Egyptian league table (cached 1 h).
- `GET /api/manifest` — app update manifest consumed by the app's update popup.
- `GET /health` — status + daily API-Football quota counter.
- Anything else: serves the Flutter web build from `./public` if present.

## Env

- `APIFOOTBALL_KEY` (required for Egypt endpoints; free key from dashboard.api-football.com)
- `EGYPT_LEAGUE_ID` (default 233 = Egyptian Premier League; verify after signup)
- `EGYPT_SEASON` (default 2026)
- `APP_VERSION_CODE`, `APP_VERSION_NAME`, `APP_NOTES`, `APK_URL` (update manifest)
- `PORT` (set by Render)

## Run

    node server.js
