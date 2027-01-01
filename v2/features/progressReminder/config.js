// Resolution: Supabase progress_reminder_config (is_active) > env fallback
// (config.progressReminderEnv). Env pairs load synchronously so the live
// tracker works before the DB call; loadDatabaseConfig() replaces them.
const env = require('../../config');
const db = require('../../db');
const { isValidHHMM } = require('../../lib/time');
const str = (v) => String(v ?? '').trim();
const timeOr = (v, d) => (isValidHHMM(v) ? v : d);

function parseTrackedMembers(raw) {
  if (Array.isArray(raw)) return raw.map((id) => String(id).trim()).filter(Boolean);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw.trim());
    if (Array.isArray(parsed)) return parsed.map((id) => String(id).trim()).filter(Boolean);
  } catch { /* fall through to comma list */ }
  return raw.replace(/[\[\]"']/g, '').split(',').map((s) => s.trim()).filter(Boolean);
}

function normalize(row = {}) {
  const t = (a, b, d) => timeOr(str(row[a] ?? row[b]), d);
  return {
    communityServerId: str(row.communityServerId ?? row.community_server_id),
    communityProgressChannelId: str(row.communityProgressChannelId ?? row.community_progress_channel_id),
    clanServerId: str(row.clanServerId ?? row.clan_server_id),
    clanReminderChannelId: str(row.clanReminderChannelId ?? row.clan_reminder_channel_id),
    trackedMembers: parseTrackedMembers(row.trackedMembers ?? row.tracked_members),
    firstReminderTime: t('firstReminderTime', 'first_reminder_time', '21:00'),
    secondReminderTime: t('secondReminderTime', 'second_reminder_time', '23:00'),
    inactiveAlertTime: t('inactiveAlertTime', 'inactive_alert_time', '10:00'),
  };
}

const e = env.progressReminderEnv || {};
const envPair = normalize({ ...e, trackedMembers: e.trackedMembersRaw });
let pairs = envPair.communityProgressChannelId ? [envPair] : [];
const getPairs = () => pairs;

async function loadDatabaseConfig() {
  try {
    if (!db.isConfigured()) { console.log('[ProgressReminder] Supabase unconfigured - env fallback pairs:', pairs.length); return pairs; }
    const client = db.getClient();
    if (!client) return pairs;
    const { data, error } = await client.from('progress_reminder_config').select('*').eq('is_active', true);
    if (error) throw error;
    if (data?.length) {
      pairs = data.map(normalize).filter((p) => p.communityProgressChannelId);
      pairs.forEach((p, i) => console.log(`[ProgressReminder] Pair ${i + 1} from DB: progress=${p.communityProgressChannelId} clanReminder=${p.clanReminderChannelId} tracked=${p.trackedMembers.length} times=${p.firstReminderTime}/${p.secondReminderTime}/${p.inactiveAlertTime}`));
    } else console.log('[ProgressReminder] progress_reminder_config empty - keeping env fallback pairs:', pairs.length);
  } catch (err) { console.warn('[ProgressReminder] DB config load failed, keeping env fallback:', err.message); }
  return pairs;
}
module.exports = { getPairs, loadDatabaseConfig };
