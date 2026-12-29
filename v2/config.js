// Central configuration for BeeLert v2. Everything env-driven; defaults only
// for channel/feature IDs that were hardcoded in v1. No secrets in defaults.
const path = require('path');

const str = (value, fallback = '') => {
  const v = (value ?? '').toString().trim();
  return v || fallback;
};

// Schedule-meet channels: ONE env var, comma-separated list allowed so the
// bot can run the meeting panel/wizard in several servers at once, e.g.
// SCHEDULE_MEET_CHANNEL_ID=111,222 (SCHEDULE_MEET_CHANNEL_IDS also accepted).
const scheduleMeetChannelIds = str(
  process.env.SCHEDULE_MEET_CHANNEL_IDS || process.env.SCHEDULE_MEET_CHANNEL_ID,
).split(',').map((s) => s.trim()).filter(Boolean);

// Welcome channels: comma-separated list allowed so the bot can post the
// welcome message in each server's own welcome channel, e.g.
// WELCOME_CHANNEL_ID=111,222 (WELCOME_CHANNEL_IDS also accepted).
const welcomeChannelIds = str(
  process.env.WELCOME_CHANNEL_IDS || process.env.WELCOME_CHANNEL_ID,
).split(',').map((s) => s.trim()).filter(Boolean);

// Festival wish channels: comma-separated list allowed so the daily
// festival greeting can post in several servers/channels at once, e.g.
// FESTIVAL_CHANNEL_ID=111,222 (FESTIVAL_CHANNEL_IDS also accepted).
// Empty = fall back to CHANNEL_ID (general channel).
const festivalChannelIds = str(
  process.env.FESTIVAL_CHANNEL_IDS || process.env.FESTIVAL_CHANNEL_ID,
).split(',').map((s) => s.trim()).filter(Boolean);

// Meeting summary channel: scheduled-meeting reports AND voice-monitor daily
// report both post here (owner decision — no separate REPORT_CHANNEL_ID).
const meetingSummaryChannelId = str(process.env.MEETING_SUMMARY_CHANNEL_ID);

const config = {
  token: str(process.env.BOT_TOKEN || process.env.DISCORD_TOKEN),
  port: Number(process.env.PORT) || 3000,
  httpEnabled: process.env.NO_HTTP !== 'true',

  // Generic REST proxy support (any provider). Unset = direct discord.com.
  discordApiBase: str(
    process.env.DISCORD_API_PROXY || process.env.DISCORD_PROXY_URL || 'https://discord.com/api'
  ).replace(/\/+$/, ''),

  // New-portal DB connection (Supabase, default public schema).
  // Accepts the portal's NEXT_PUBLIC_* names too.
  supabase: {
    url: str(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL).replace(/\/+$/, ''),
    key: str(
      process.env.SUPABASE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    ),
  },

  openRouter: {
    apiKey: str(process.env.OPENROUTER_API_KEY),
    model: str(process.env.OPENROUTER_MODEL, 'openrouter/free'),
  },

  generalChannelId: str(process.env.CHANNEL_ID),
  // Deploy/startup announcement channel (defaults to general channel).
  startupChannelId: str(process.env.STARTUP_CHANNEL_ID || process.env.CHANNEL_ID),
  // Festival wishes only: first value (back-compat) + full list. Empty list
  // means wishes fall back to generalChannelId (see features/wishes.js).
  festivalChannelId: festivalChannelIds[0] || '',
  festivalChannelIds,
  geminiChannelId: str(process.env.GEMINI_CHANNEL_ID),
  welcomeChannelId: welcomeChannelIds[0] || '',
  welcomeChannelIds,
  // First schedule channel (back-compat single value) + full list (multi-server).
  scheduleMeetChannelId: scheduleMeetChannelIds[0] || '',
  scheduleMeetChannelIds,
  meetingSummaryChannelId,

  clanRoleId: str(process.env.CLAN_ROLE_ID),
  roleName: str(process.env.ROLE_NAME, 'Basher'),
  // Optional image/card attached to birthday wishes (fallback when user has no avatar_url).
  birthdayCardUrl: str(process.env.BIRTHDAY_CARD_URL),

  loungeVcId: str(process.env.LOUNGE_VOICE_CHANNEL_ID),
  meetingVoiceChannels: [
    { id: str(process.env.LOUNGE_VOICE_CHANNEL_ID), name: 'Lounge' },
    { id: str(process.env.AURA_VOICE_CHANNEL_ID), name: 'Aura-7f Space' },
    { id: str(process.env.MEETING_ROOM1_CHANNEL_ID), name: 'Meeting Room 1' },
    { id: str(process.env.MEETING_ROOM2_CHANNEL_ID), name: 'Meeting Room 2' },
    { id: str(process.env.GUEST_VOICE_CHANNEL_ID), name: 'Guest' },
  ].filter((c) => c.id),

  // Progress reminder: single-pair env fallback. Primary source is the
  // progress_reminder_config DB table (set later by owner).
  progressReminderEnv: {
    communityServerId: str(process.env.COMMUNITY_SERVER_ID),
    communityProgressChannelId: str(process.env.COMMUNITY_PROGRESS_CHANNEL_ID),
    clanServerId: str(process.env.CLAN_SERVER_ID),
    clanReminderChannelId: str(process.env.CLAN_REMINDER_CHANNEL_ID),
    trackedMembersRaw: str(process.env.TRACKED_MEMBERS),
    firstReminderTime: str(process.env.FIRST_REMINDER_TIME || process.env.REMINDER_TIME, '21:00'),
    secondReminderTime: str(process.env.SECOND_REMINDER_TIME, '23:00'),
    inactiveAlertTime: str(process.env.INACTIVE_ALERT_TIME, '10:00'),
  },

  voiceMonitor: {
    mainServerId: str(process.env.MAIN_SERVER_ID),
    clanServerId: str(process.env.VOICE_REPORT_SERVER_ID || process.env.CLAN_SERVER_ID),
    // Daily voice report posts to the meeting summary channel (by design).
    reportChannelId: meetingSummaryChannelId,
    clans: [
      { key: 'AURA', name: 'AURA', emoji: '🟢', channelId: str(process.env.AURA_VC_ID) },
      { key: 'BELMONT', name: 'BELMONT', emoji: '🔵', channelId: str(process.env.BELMONT_VC_ID) },
      { key: 'LUMINA', name: 'LUMINA', emoji: '🟣', channelId: str(process.env.LUMINA_VC_ID) },
      { key: 'SHADASTRIA', name: 'SHADASTRIA', emoji: '🟠', channelId: str(process.env.SHADASTRIA_VC_ID) },
    ].filter((c) => c.channelId),
    reportCron: '0 23 * * *',
  },

  // TODO(owner): voice-status-tracker changes pending spec. Monitored list =
  // primary channel + optional csv extras; log destination below.
  vcStatusTracker: {
    enabled: process.env.VC_STATUS_TRACKER_ENABLED !== 'false',
    channelIds: [
      str(process.env.VC_STATUS_TRACKER_CHANNEL_ID),
      ...str(process.env.VC_STATUS_ADDITIONAL_MONITORED_CHANNELS)
        .split(',').map((s) => s.trim()).filter(Boolean),
    ].filter(Boolean),
    logServerId: str(process.env.VC_STATUS_LOG_SERVER_ID),
    logChannelId: str(process.env.VC_STATUS_LOG_CHANNEL_ID),
    auditWindowSec: 15,
    dedupWindowMs: 5000,
  },

  keepAliveUrl: str(process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || process.env.SELF_URL),
  adminSecret: str(process.env.ADMIN_SECRET),
  dataDir: path.join(__dirname, 'data'),
};

module.exports = config;
