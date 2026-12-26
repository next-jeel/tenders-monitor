# Tenders Monitor Agent Notes

Public repository (`next-jeel/tenders-monitor`) monitoring Saudi Arabia EV tenders for **Climatech Charger** and **EVS**. `CLAUDE.md` points here (`@AGENTS.md`). See [README.md](README.md) for usage and CLI flags.

## Stack

- **Runtime:** Zero-browser TypeScript / **Node.js 26 LTS** ESM (`engines.node >= 26.0.0`, built-in `node:sqlite`, `node:test`, `node:util` `parseArgs`). Dev VMs often default to Node 22 — switch to Node 26 before running commands.
- **Dependencies:** Minimal runtime footprint (`node-html-parser`, `yaml`), 9 plain-HTTPS Saudi tender scrapers (no Chromium/Playwright).
- **Outputs:** Daily & cumulative CSVs (`output/`), SQLite dedup store (`output/seen_tenders.db`), Telegram HTML digest, and CRM JSON feed (`feed/tenders.json`, schema `version: 1`) published to the `tender-feed` branch.

## Commands

```sh
npm run typecheck          # tsc --noEmit
npm run lint               # eslint src tests
npm run build              # tsc (incremental via dist/.tsbuildinfo)
npm test                   # npm run build && node --test dist/tests/*.test.js
npm audit --audit-level=low
npm start -- --dry-run --no-telegram
```

Before pushing changes, run `typecheck`, `lint`, `build`, `test`, and `npm audit --audit-level=low`.

## Branching & CI Governance

- **Default branch is `master`** (not `main`), protected by Ruleset `29925738`: requires exact status check context `test` (`.github/workflows/ci.yml`), squash merges, linear history, and resolved review threads. Never rename the `test` job.
- **`.github/workflows/security.yml` must stay inline** (synced to `next-jeel/web-platform@v1.25.0`): because this repo is **public**, GitHub Actions cannot call reusable workflows in the private `next-jeel/web-platform` repository. Keep SHA-256 verification and `curl --retry` intact.

## Key Invariants & Traps

- **Single-file SQLite dedup (`src/dedup.ts`):** Never enable WAL mode (`PRAGMA journal_mode = WAL`). `.github/workflows/daily-monitor.yml` caches only `output/seen_tenders.db` without `-wal`/`-shm` sidecars. Preserve the `sha256[:16]` dedup hash compatibility.
- **Cross-repo `climatech-crm` contract (`src/feed.ts`):** `climatech-crm` reads `tenders.json` (`version: 1`) from the `tender-feed` branch via `app/src/worker/tenderFeed.ts` (`parseFeed()`) and triggers `daily-monitor.yml` via `workflow_dispatch` whenever `generated_at` is ≥ 5 hours old (`RUN_EVERY_HOURS = 5`). Keep the v1 schema backward-compatible.
- **HTML stripping order (`src/scrapers/base.ts`, `src/pipeline.ts`, `src/feed.ts`):** Always strip `<...>` HTML tags *before* decoding HTML entities (use `stripHtml`) so escaped text like `&lt;Repair&gt;` is preserved rather than dropped; preserve numeric entity code-point bounds checks (`1..0x10FFFF`, no surrogates/NUL).
- **Workflow-grep tests (`tests/pipeline.test.ts`):** Tests assert literal strings in `.github/workflows/daily-monitor.yml` (off-the-hour cron schedules `17 4/9/14 * * *`, `git ls-remote --heads`, `GIT_CONFIG_KEY_0` for `GH_TOKEN` instead of CLI argv, `success()` publish gate, `--purge`, `output/all_tenders.csv` caching). Run `npm test` after any workflow change.
- **Timer hygiene in tests (`tests/`):** Never leave a ref'd multi-second `setTimeout` alive past test completion — call `.unref()` or clear timers so `node --test` exits immediately.
- **Keywords (`config/keywords.yaml`, `src/keywords.ts`):** Single source of truth for EN/AR EV matching (line 2 still has a historical comment mentioning Python; the codebase is pure TypeScript/Node 26). Preserve `evsSupplyNegative` and false-positive guards covered by `tests/keywords.test.ts` and `tests/keyword-coverage.test.ts`.
- **Upstream scraper limits:** Etimad (`tenders.etimad.sa`) requires sequential cookie-jar pagination (`PageSize <= 24`, ~20 req/min); TendersInfo triggers HTTP 429 above `maxConcurrency = 2`.
