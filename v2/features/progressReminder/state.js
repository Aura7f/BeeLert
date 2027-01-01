// Posted/reminded dedup. Local JSON (shared store) is written first, then
// mirrored to Supabase; reads merge DB + local. Pair args may be a pair
// object or a community-progress channel-id string.
const db = require('../../db');
const store = require('../../lib/store');
const { istDateString, addDays } = require('../../lib/time');
const FILE = 'progress-reminder-state.json';
const TYPES = ['first', 'second', 'inactive'];
const fresh = () => ({ date: istDateString(), channels: {} });
let current = store.load(FILE, null);
if (!current || current.date !== istDateString() || !current.channels || typeof current.channels !== 'object') { current = fresh(); store.save(FILE, current); }
const persist = () => store.save(FILE, current);
const supa = () => { try { return db.isConfigured() ? db.getClient() : null; } catch { return null; } };
const chanId = (x) => (typeof x === 'string' ? x : x?.communityProgressChannelId) || 'unknown';
const trackedOf = (x, explicit) => (Array.isArray(explicit) ? explicit : Array.isArray(x) ? x : x?.trackedMembers || []).map(String);

function rollDate() {
  const today = istDateString();
  if (current.date !== today) { console.log(`[ProgressReminder] New IST day (${today}) - resetting local state`); current = fresh(); persist(); }
  return today;
}
function channelState(pairOrId) {
  rollDate();
  const id = chanId(pairOrId);
  if (!current.channels[id]) current.channels[id] = { posted: [], reminded: { first: [], second: [], inactive: [] } };
  const cs = current.channels[id];
  if (!Array.isArray(cs.posted)) cs.posted = [];
  if (!cs.reminded || typeof cs.reminded !== 'object') cs.reminded = {};
  for (const t of TYPES) if (!Array.isArray(cs.reminded[t])) cs.reminded[t] = [];
  return cs;
}

async function markPosted(pairOrId, userId) {
  const cs = channelState(pairOrId);
  const id = String(userId);
  if (!cs.posted.includes(id)) { cs.posted.push(id); persist(); }
  const client = supa();
  if (!client) return;
  try {
    const { error } = await client.from('progress_updates').upsert(
      { discord_user_id: id, update_date: istDateString(), channel_id: chanId(pairOrId) },
      { onConflict: 'discord_user_id,update_date,channel_id' });
    if (error) console.warn('[ProgressReminder] progress_updates upsert failed:', error.message);
  } catch (err) { console.warn('[ProgressReminder] progress_updates upsert failed:', err.message); }
}

async function getPostedMembersToday(pairOrId, trackedMembers) {
  const cs = channelState(pairOrId);
  const local = new Set(cs.posted);
  const tracked = trackedOf(pairOrId, trackedMembers);
  const client = supa();
  if (!client || !tracked.length) return local;
  try {
    const { data, error } = await client.from('progress_updates').select('discord_user_id').eq('update_date', istDateString()).in('discord_user_id', tracked);
    if (error) throw error;
    const merged = new Set([...local, ...(data || []).map((r) => String(r.discord_user_id))]);
    cs.posted = [...merged]; persist();
    return merged;
  } catch (err) { console.warn('[ProgressReminder] DB posted lookup failed, using local:', err.message); return local; }
}

// No progress on neither yesterday nor day-before (IST). [] if DB
// unconfigured or progress_updates empty (false-positive guard).
async function getInactiveMembers(pairOrId, trackedMembers) {
  const tracked = trackedOf(pairOrId, trackedMembers);
  if (!tracked.length) return [];
  const client = supa();
  if (!client) { console.warn('[ProgressReminder] DB required for inactive check - returning []'); return []; }
  const today = istDateString();
  try {
    const { count, error } = await client.from('progress_updates').select('*', { count: 'exact', head: true });
    if (error || !count) { console.warn('[ProgressReminder] progress_updates empty/unreadable - skipping inactive alert'); return []; }
    const { data, error: qErr } = await client.from('progress_updates').select('discord_user_id,update_date')
      .in('discord_user_id', tracked).in('update_date', [addDays(today, -1), addDays(today, -2)]);
    if (qErr) throw qErr;
    const active = new Set((data || []).map((r) => String(r.discord_user_id)));
    return tracked.filter((id) => !active.has(id));
  } catch (err) { console.error('[ProgressReminder] Inactive check failed:', err.message); return []; }
}

async function isReminded(pairOrId, userId, type) {
  const cs = channelState(pairOrId);
  const id = String(userId);
  if (cs.reminded[type]?.includes(id)) return true;
  const channelId = typeof pairOrId === 'string' ? pairOrId : pairOrId?.communityProgressChannelId;
  const client = supa();
  if (!client || !channelId) return false;
  try {
    const { data, error } = await client.from('progress_reminder_logs').select('id')
      .eq('community_progress_channel_id', channelId).eq('discord_user_id', id)
      .eq('reminder_type', type).eq('reminder_date', istDateString()).limit(1);
    if (error) throw error;
    if (data?.length) { if (!cs.reminded[type].includes(id)) { cs.reminded[type].push(id); persist(); } return true; }
  } catch (err) { console.warn('[ProgressReminder] DB reminded lookup failed, using local:', err.message); }
  return false;
}

async function markReminded(pairOrId, userId, type) {
  const cs = channelState(pairOrId);
  const id = String(userId);
  if (cs.reminded[type].includes(id)) return;
  cs.reminded[type].push(id); persist();
  const channelId = typeof pairOrId === 'string' ? pairOrId : pairOrId?.communityProgressChannelId;
  const client = supa();
  if (!client || !channelId) return;
  try {
    const { error } = await client.from('progress_reminder_logs').insert({
      community_progress_channel_id: channelId, discord_user_id: id, reminder_type: type,
      reminder_date: istDateString(), progress_submitted: false, reminder_sent: true,
    });
    if (error) console.warn('[ProgressReminder] reminder log insert failed:', error.message);
  } catch (err) { console.warn('[ProgressReminder] reminder log insert failed:', err.message); }
}

function resetStateForNewDay() { current = fresh(); persist(); console.log('[ProgressReminder] Local state reset for new day:', current.date); }
module.exports = {
  markPosted, getPostedMembersToday, getInactiveMembers, isReminded, markReminded,
  resetStateForNewDay, isDbConfigured: () => Boolean(supa()), getTodayString: istDateString,
  getCurrentState: () => { rollDate(); return current; },
};
