// VoiceMonitor config: seeded from central config.voiceMonitor (env/defaults),
// optionally overridden by the active voice_monitor_config row in Supabase.
const rootConfig = require('../../config');
const { getClient, isConfigured } = require('../../db');

const CLAN_VC_COLUMNS = { AURA: 'aura_vc_id', BELMONT: 'belmont_vc_id', LUMINA: 'lumina_vc_id', SHADASTRIA: 'shadastria_vc_id' };
const CLAN_DEFS = [
  { key: 'AURA', name: 'AURA', emoji: '🟢' },
  { key: 'BELMONT', name: 'BELMONT', emoji: '🔵' },
  { key: 'LUMINA', name: 'LUMINA', emoji: '🟣' },
  { key: 'SHADASTRIA', name: 'SHADASTRIA', emoji: '🟠' },
];

let cfg = null;

function build() {
  const vm = rootConfig.voiceMonitor || {};
  cfg = {
    mainServerId: vm.mainServerId || '',
    clanServerId: vm.clanServerId || '',
    reportChannelId: vm.reportChannelId || '',
    reportCron: vm.reportCron || '0 23 * * *',
    clans: (vm.clans || []).map((c) => ({ ...c })),
    CHANNEL_TO_CLAN: new Map(),
  };
  rebuildMaps();
  return cfg;
}

// Rebuild derived lookup after any override so CHANNEL_TO_CLAN never goes stale.
function rebuildMaps() {
  cfg.CHANNEL_TO_CLAN = new Map(cfg.clans.filter((c) => c.channelId).map((c) => [String(c.channelId), c]));
}

function isMonitoredVc(id) {
  return Boolean(id && cfg.CHANNEL_TO_CLAN.has(String(id)));
}

function getConfig() {
  return {
    mainServerId: cfg.mainServerId,
    clanServerId: cfg.clanServerId,
    reportChannelId: cfg.reportChannelId,
    reportCron: cfg.reportCron,
    clans: cfg.clans,
    CHANNEL_TO_CLAN: cfg.CHANNEL_TO_CLAN,
    isMonitoredVc,
  };
}

// Optional supabase client param (tests); defaults to the shared v2 client.
async function loadDatabaseConfig(supabaseClient) {
  if (!cfg) build();
  try {
    const supabase = supabaseClient || (isConfigured() ? getClient() : null);
    if (!supabase) return getConfig();
    const { data, error } = await supabase
      .from('voice_monitor_config')
      .select('*')
      .eq('is_active', true)
      .limit(1);
    if (error || !data?.length) return getConfig();

    const row = data[0];
    const clanServerId = row.voice_report_server_id || row.clan_server_id;
    if (clanServerId) cfg.clanServerId = String(clanServerId).trim();
    // NOTE: row.report_channel_id is intentionally IGNORED — the daily voice
    // report posts to the meeting summary channel (config.meetingSummaryChannelId,
    // also cfg.reportChannelId from build()), which is the single report home
    // for meetings + voice monitor. DB row value no longer takes effect.
    if (row.main_server_id) cfg.mainServerId = String(row.main_server_id).trim();
    if (row.cron_schedule) cfg.reportCron = String(row.cron_schedule).trim();

    // Override per-clan channels, then rebuild the CHANNEL_TO_CLAN map.
    // Seed missing clans from CLAN_DEFS so DB-only config (no *_VC_ID env) works.
    const existingByKey = new Map((cfg.clans || []).map((c) => [c.key, c]));
    cfg.clans = CLAN_DEFS.map((def) => {
      const existing = existingByKey.get(def.key) || {};
      const col = CLAN_VC_COLUMNS[def.key];
      const channelId = String((col && row[col]) || existing.channelId || '').trim();
      return { ...def, ...existing, key: def.key, name: existing.name || def.name, emoji: existing.emoji || def.emoji, channelId };
    }).filter((c) => c.channelId);
    rebuildMaps();
    console.log('[VoiceMonitor] Loaded config override from Supabase voice_monitor_config');
  } catch (err) {
    console.warn('[VoiceMonitor] loadDatabaseConfig failed, using env defaults:', err.message);
  }
  return getConfig();
}

build();
module.exports = { getConfig, loadDatabaseConfig };
