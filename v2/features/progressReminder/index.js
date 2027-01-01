// Entry point. init() registers the live tracker first (no posts missed
// during startup), then loads DB config, scans today, starts scheduler.
const featureConfig = require('./config');
const tracker = require('./tracker');
const scheduler = require('./scheduler');
const notifier = require('./notifier');
const state = require('./state');
const db = require('../../db');

async function init(client) {
  try { tracker.registerMessageListener(client); } catch (err) { console.error('[ProgressReminder] Tracker registration failed:', err.message); }
  try { await featureConfig.loadDatabaseConfig(); } catch (err) { console.error('[ProgressReminder] DB config load failed:', err.message); }
  const pairs = featureConfig.getPairs();
  if (!pairs?.length) { console.log('[ProgressReminder] No pairs configured - tracker listener stays registered but idle'); return; }
  for (const pair of pairs) { try { await tracker.scanToday(client, pair); } catch (err) { console.error('[ProgressReminder] Startup scan failed:', err.message); } }
  try { scheduler.start(client); } catch (err) { console.error('[ProgressReminder] Scheduler start failed:', err.message); }
  console.log('[ProgressReminder] Initialized with', pairs.length, 'pair(s)');
}
const getPairs = () => featureConfig.getPairs();

async function byIndex(client, pairIndex, run, label) {
  const pair = featureConfig.getPairs()[Number(pairIndex)];
  if (!pair) { console.warn(`[ProgressReminder] ${label}: no pair at index ${pairIndex}`); return false; }
  await run(client, pair);
  return true;
}
const runFirstReminderByIndex = (client, idx) => byIndex(client, idx, notifier.runFirstReminder, 'first reminder');
const runSecondReminderByIndex = (client, idx) => byIndex(client, idx, notifier.runSecondReminder, 'second reminder');
const runInactiveAlertByIndex = (client, idx) => byIndex(client, idx, notifier.runInactiveAlert, 'inactive alert');

const userCache = new Map();
async function userDetails(client, userId) {
  if (userCache.has(userId)) return userCache.get(userId);
  const fallback = `User_${String(userId).slice(-4)}`;
  let details = { username: fallback, displayName: fallback, avatarUrl: 'https://cdn.discordapp.com/embed/avatars/0.png' };
  try {
    const user = await client.users.fetch(userId);
    if (user) {
      details = {
        username: user.username || fallback,
        displayName: user.globalName || user.username || fallback,
        avatarUrl: typeof user.displayAvatarURL === 'function' ? user.displayAvatarURL({ size: 128 }) : details.avatarUrl,
      };
      userCache.set(userId, details);
    }
  } catch { /* keep fallback uncached so a later call can retry */ }
  return details;
}

async function getStatus(client) {
  const result = [];
  const pairs = featureConfig.getPairs();
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    let posted = new Set(); let inactive = [];
    try { posted = await state.getPostedMembersToday(pair); } catch (err) { console.warn('[ProgressReminder] getStatus posted lookup failed:', err.message); }
    try { inactive = await state.getInactiveMembers(pair); } catch { inactive = []; }
    const members = [];
    for (const userId of pair.trackedMembers || []) {
      const d = await userDetails(client, userId);
      members.push({
        userId, username: d.username, displayName: d.displayName, avatarUrl: d.avatarUrl,
        hasPosted: posted.has(userId), isInactive: inactive.includes(userId),
        reminded: {
          first: await state.isReminded(pair, userId, 'first'),
          second: await state.isReminded(pair, userId, 'second'),
          inactive: await state.isReminded(pair, userId, 'inactive'),
        },
      });
    }
    result.push({
      index: i, communityServerId: pair.communityServerId, communityProgressChannelId: pair.communityProgressChannelId,
      clanServerId: pair.clanServerId, clanReminderChannelId: pair.clanReminderChannelId,
      trackedMembers: [...(pair.trackedMembers || [])],
      firstReminderTime: pair.firstReminderTime, secondReminderTime: pair.secondReminderTime, inactiveAlertTime: pair.inactiveAlertTime,
      members,
    });
  }
  return result;
}

// Latest raw Supabase rows: { reminderLogs, progressUpdates }, [] each when
// the DB is unconfigured or that query fails.
async function getDatabaseLogs() {
  const empty = { reminderLogs: [], progressUpdates: [] };
  let client = null;
  try { client = db.isConfigured() ? db.getClient() : null; } catch { return empty; }
  if (!client) return empty;
  const latest = async (table) => {
    const { data, error } = await client.from(table).select('*').order('created_at', { ascending: false }).limit(15);
    if (error) throw error;
    return data || [];
  };
  const [logs, updates] = await Promise.allSettled([latest('progress_reminder_logs'), latest('progress_updates')]);
  if (logs.status === 'rejected') console.warn('[ProgressReminder] reminder logs query failed:', logs.reason.message);
  if (updates.status === 'rejected') console.warn('[ProgressReminder] progress updates query failed:', updates.reason.message);
  return { reminderLogs: logs.status === 'fulfilled' ? logs.value : [], progressUpdates: updates.status === 'fulfilled' ? updates.value : [] };
}
module.exports = { init, getPairs, runFirstReminderByIndex, runSecondReminderByIndex, runInactiveAlertByIndex, getStatus, getDatabaseLogs };
