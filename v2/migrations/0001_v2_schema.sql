-- BeeLert v2 schema for the NEW portal DB. Run in the portal's SQL editor.
-- Only tables the v2 features need (meetings + VC-status tracker are
-- in-memory / Discord-events based and intentionally have NO tables).
-- Safe to re-run (IF NOT EXISTS / drop-policy patterns).

-- 1) Personal DM daily reminders (features/personalReminders.js)
CREATE TABLE IF NOT EXISTS daily_reminders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL UNIQUE,
    time TEXT NOT NULL,                    -- HH:MM 24h IST
    custom_message TEXT,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_daily_reminders_time ON daily_reminders(time);

-- 2) Birthdays + festivals (features/wishes.js)
CREATE TABLE IF NOT EXISTS birthdays (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    discord_user_id TEXT NOT NULL UNIQUE,
    name TEXT,
    month_day TEXT NOT NULL,               -- MM-DD (IST)
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS festivals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    festival_date DATE NOT NULL,
    emoji TEXT DEFAULT '🎉',
    type TEXT DEFAULT 'global',
    year INT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE (name, festival_date)
);
CREATE INDEX IF NOT EXISTS idx_festivals_year_date ON festivals(year, festival_date);

CREATE TABLE IF NOT EXISTS festival_updates (
    year INT PRIMARY KEY,
    source TEXT,
    fetched_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 3) Progress reminder (features/progressReminder/)
CREATE TABLE IF NOT EXISTS progress_reminder_config (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    community_server_id TEXT NOT NULL,
    community_progress_channel_id TEXT NOT NULL UNIQUE,
    clan_server_id TEXT NOT NULL,
    clan_reminder_channel_id TEXT NOT NULL,
    tracked_members JSONB NOT NULL DEFAULT '[]'::jsonb,
    first_reminder_time TEXT NOT NULL DEFAULT '21:00',
    second_reminder_time TEXT NOT NULL DEFAULT '23:00',
    inactive_alert_time TEXT NOT NULL DEFAULT '10:00',
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS progress_updates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    discord_user_id TEXT NOT NULL,
    update_date DATE NOT NULL,             -- IST date
    channel_id TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE (discord_user_id, update_date, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_progress_updates_date ON progress_updates(update_date);

CREATE TABLE IF NOT EXISTS progress_reminder_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    community_progress_channel_id TEXT NOT NULL,
    discord_user_id TEXT NOT NULL,
    reminder_type TEXT NOT NULL,           -- first | second | inactive
    reminder_date DATE NOT NULL,           -- IST date
    progress_submitted BOOLEAN DEFAULT false,
    reminder_sent BOOLEAN DEFAULT true,
    reminder_time TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    UNIQUE (community_progress_channel_id, discord_user_id, reminder_type, reminder_date)
);

-- 4) Voice monitor (features/voiceMonitor/)
CREATE TABLE IF NOT EXISTS voice_monitor_config (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    main_server_id TEXT,
    voice_report_server_id TEXT,
    clan_server_id TEXT,
    report_channel_id TEXT,
    aura_vc_id TEXT,
    belmont_vc_id TEXT,
    lumina_vc_id TEXT,
    shadastria_vc_id TEXT,
    cron_schedule TEXT DEFAULT '0 23 * * *',
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS daily_voice_monitor_sessions (
    session_id TEXT PRIMARY KEY,
    discord_user_id TEXT NOT NULL,
    username TEXT,
    display_name TEXT,
    clan_name TEXT,
    guild_id TEXT,
    channel_id TEXT NOT NULL,
    channel_name TEXT,
    session_date DATE NOT NULL,            -- IST date
    join_time TIMESTAMP WITH TIME ZONE,
    leave_time TIMESTAMP WITH TIME ZONE,
    duration_seconds INT DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_date ON daily_voice_monitor_sessions(session_date);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_user ON daily_voice_monitor_sessions(discord_user_id);

CREATE TABLE IF NOT EXISTS daily_voice_report_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_date DATE NOT NULL UNIQUE,      -- IST date
    total_sessions INT DEFAULT 0,
    active_members INT DEFAULT 0,
    total_duration_seconds INT DEFAULT 0,
    status TEXT DEFAULT 'pending',         -- pending | sent | failed
    sent_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- RLS: permissive anon policies like v1 (bot uses anon key server-side).
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'daily_reminders','birthdays','festivals','festival_updates',
    'progress_reminder_config','progress_updates','progress_reminder_logs',
    'voice_monitor_config','daily_voice_monitor_sessions','daily_voice_report_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS "Enable all for anon" ON %I', t);
    EXECUTE format('CREATE POLICY "Enable all for anon" ON %I FOR ALL USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- Example progress-reminder pair (edit server/channel/member IDs, or insert
-- via portal UI). Left commented: owner finalizes progress-reminder config.
-- INSERT INTO progress_reminder_config
--   (community_server_id, community_progress_channel_id, clan_server_id,
--    clan_reminder_channel_id, tracked_members,
--    first_reminder_time, second_reminder_time, inactive_alert_time)
-- VALUES ('<community guild>', '<progress channel>', '<clan guild>',
--         '<clan reminder channel>', '["<discord user id>"]'::jsonb,
--         '21:00', '23:00', '10:00')
-- ON CONFLICT (community_progress_channel_id) DO NOTHING;
