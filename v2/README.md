# BeeLert v2

Clean rewrite. v1 (full legacy code, incl. programming challenges, voice
points, clan-status audio, dashboards, Cloudflare worker) is archived in
`../v1` and is not loaded by v2.

## Features (v2 only)

1. **Personal DM reminders** — `!reminder` guided setup, natural language
   ("remind me at 9 PM", optional custom message), `!status`, `!pause`,
   `!resume`, `!change time/message`, `!stop`. Daily DM at the set IST time.
2. **AI chat** — OpenRouter (free-model fallback chain): DM chat with memory
   (20 msgs / 6h), `GEMINI_CHANNEL_ID` Thanglish channel chat (24h auto-delete),
   `@mention` chat, `!clear`.
3. **Meeting scheduling** — panel in schedule channel: form modal + chat
   wizard, view/cancel, Discord voice events, attendance %, overtime tracking,
   final reports, restart recovery; lounge informal ≥10 min summaries.
4. **Birthday wishes** — daily 07:00 IST, AI-generated (`birthdays` table).
5. **Festival wishes** — daily 08:00 IST, AI-generated (`festivals` table);
   calendar refreshed every Jan 2 + when stale at startup (AI, lunar-verified).
6. **Welcome** — guest role auto-assign + welcome message on join.
7. **Prefix commands** — `!help`, `!status`, `!checkbirthday`,
   `!deleteevents` (admin); DM: `!help`, `!reminder`, `!status`, `!pause`,
   `!resume`, `!change time/message`, `!stop`, `!clear`.
8. **Web endpoints** — `GET /ping`, `GET /health`, `GET /status`, `GET /`
   (service info), progress-reminder API (below).
9. **Progress reminder** — tracks tracked members posting in the community
   progress channel (+ appreciation messages), startup rescan; DM reminders
   at configured times (default 21:00 / 23:00) and a 10:00 next-day inactive
   alert in the clan channel. Config priority: `progress_reminder_config`
   DB table > env pairs. **Owner will finalize exact setup later** — all
   times/members/channels live in DB/env, nothing else hardcoded.
10. **Voice monitor** — AURA/BELMONT/LUMINA/SHADASTRIA session tracking,
    restart recovery, daily 23:00 IST report embed to the clan report channel.
11. **Voice status tracker** — realtime VC-status set/edit/clear logging with
    audit-verified actor + emoji diff. **Owner changes pending** — monitored
    channels/log destination/audit window are env/config points
    (`config.vcStatusTracker`, marked TODO).
12. **Terms & Privacy pages** — `/terms`, `/privacy` (+ aliases).

Slash: `/testdm` (admin, runs the progress-reminder DM check manually).

Explicitly **not** in v2 (v1 only): programming challenges, voice points /
leaderboards, progress-points posting, clan-status audio, dashboards,
instance lock (run **one** v2 instance per token), main-server quiet mode.

## Database (new portal)

Apply `migrations/0001_v2_schema.sql` in the new portal's SQL editor, then
set `SUPABASE_URL` / `SUPABASE_KEY` in `v2/.env` (or Render env) to that
portal. Tables: `daily_reminders`, `birthdays`, `festivals`,
`festival_updates`, `progress_reminder_config`, `progress_updates`,
`progress_reminder_logs`, `voice_monitor_config`,
`daily_voice_monitor_sessions`, `daily_voice_report_logs`.
Meetings and VC-status tracking need no tables (in-memory + Discord state).
Without DB env, v2 falls back to local JSON in `v2/data/` for reminders /
progress state / voice sessions (ephemeral on Render — DB is the source).

## Run

```bash
cd v2
cp .env.example .env   # fill values
npm install
npm start              # or npm run dev
```

Needs Discord intents: Message Content, Server Members (plus Guilds,
Guild Messages, Guild Voice States, Guild Scheduled Events).

## Deploy (Render)

Root `../render.yaml` is a Blueprint with `rootDir: v2` (name `beelert-v2`, free plan, Singapore). Secrets are prompted (`sync:false`); set the rest from
`.env.example` in the dashboard. Health: `GET /health` → check
`botOnline: true`.

Proxy: `DISCORD_API_PROXY` accepts any provider URL (unset = direct).
If Render's shared IP gets 429/403, either re-deploy (new IP), change
region, or point it at a proxy hosted elsewhere.

## API

- `GET /api/progress-reminder/status` — pairs + per-member posted/reminded state
- `GET /api/progress-reminder/database-logs` — recent reminder/progress logs
- `POST /api/progress-reminder/trigger` `{pairIndex, type: first|second|inactive}`
  — guarded by `ADMIN_SECRET` (`x-admin-key` header) when that env is set
