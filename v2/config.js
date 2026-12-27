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
  '1443135153185493033',
).split(',').map((s) => s.trim()).filter(Boolean);

// Meeting summary channel: scheduled-meeting reports AND voice-monitor daily
// report both post here (owner decision — no separate REPORT_CHANNEL_ID).
const meetingSummaryChannelId = str(process.env.MEETING_SUMMARY_CHANNEL_ID, '1442861248285773924');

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

  generalChannelId: str(process.env.CHANNEL_ID, '1350324320496255102'),
  // Deploy/startup announcement channel (defaults to general channel).
  startupChannelId: str(process.env.STARTUP_CHANNEL_ID || process.env.CHANNEL_ID, '1350324320496255102'),
  geminiChannelId: str(process.env.GEMINI_CHANNEL_ID),
  welcomeChannelId: str(process.env.WELCOME_CHANNEL_ID, '1438532221697921106'),
  // First schedule channel (back-compat single value) + full list (multi-server).
  scheduleMeetChannelId: scheduleMeetChannelIds[0] || '1443135153185493033',
  scheduleMeetChannelIds: scheduleMeetChannelIds.length ? scheduleMeetChannelIds : ['1443135153185493033'],
  meetingSummaryChannelId,

  clanRoleId: str(process.env.CLAN_ROLE_ID, '1350325011826868305'),
  roleName: str(process.env.ROLE_NAME, 'Basher'),

  loungeVcId: str(process.env.LOUNGE_VOICE_CHANNEL_ID, '1350324320672546826'),
  meetingVoiceChannels: [
    { id: str(process.env.LOUNGE_VOICE_CHANNEL_ID, '1350324320672546826'), name: 'Lounge' },
    { id: str(process.env.AURA_VOICE_CHANNEL_ID, '1350324320672546827'), name: 'Aura-7f Space' },
    { id: str(process.env.MEETING_ROOM1_CHANNEL_ID, '1350324320672546828'), name: 'Meeting Room 1' },
    { id: str(process.env.MEETING_ROOM2_CHANNEL_ID, '1367146219633119354'), name: 'Meeting Room 2' },
    { id: str(process.env.GUEST_VOICE_CHANNEL_ID, '1459945478488854641'), name: 'Guest' },
  ],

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
    mainServerId: str(process.env.MAIN_SERVER_ID, '1163002451746623528'),
    clanServerId: str(process.env.VOICE_REPORT_SERVER_ID || process.env.CLAN_SERVER_ID, '1551622661254291578'),
    // Daily voice report posts to the meeting summary channel (by design).
    reportChannelId: meetingSummaryChannelId,
    clans: [
      { key: 'AURA', name: 'AURA', emoji: '🟢', channelId: str(process.env.AURA_VC_ID, '1497644357870682324') },
      { key: 'BELMONT', name: 'BELMONT', emoji: '🔵', channelId: str(process.env.BELMONT_VC_ID, '1497644587974394087') },
      { key: 'LUMINA', name: 'LUMINA', emoji: '🟣', channelId: str(process.env.LUMINA_VC_ID, '1497644767813828648') },
      { key: 'SHADASTRIA', name: 'SHADASTRIA', emoji: '🟠', channelId: str(process.env.SHADASTRIA_VC_ID, '1497644966824906923') },
    ],
    reportCron: '0 23 * * *',
  },

  // TODO(owner): voice-status-tracker changes pending spec. Monitored list =
  // primary channel + optional csv extras; log destination below.
  vcStatusTracker: {
    enabled: process.env.VC_STATUS_TRACKER_ENABLED !== 'false',
    channelIds: [
      str(process.env.VC_STATUS_TRACKER_CHANNEL_ID, '1497644357870682324'),
      ...str(process.env.VC_STATUS_ADDITIONAL_MONITORED_CHANNELS)
        .split(',').map((s) => s.trim()).filter(Boolean),
    ],
    logServerId: str(process.env.VC_STATUS_LOG_SERVER_ID, '1551622661254291578'),
    logChannelId: str(process.env.VC_STATUS_LOG_CHANNEL_ID, '1555597926510887012'),
    auditWindowSec: 15,
    dedupWindowMs: 5000,
  },

  keepAliveUrl: str(process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || process.env.SELF_URL),
  adminSecret: str(process.env.ADMIN_SECRET),
  dataDir: path.join(__dirname, 'data'),
};

module.exports = config;
