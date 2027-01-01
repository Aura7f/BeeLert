// Live tracking + startup scan. Any post by a tracked member in the
// progress channel or its threads counts. Bot posts count only as today's
// appreciation award; credit resolves mentions > thread owner > reply ref.
const featureConfig = require('./config');
const state = require('./state');
const { istParts, istDateString } = require('../../lib/time');
const values = (c) => (!c ? [] : Array.isArray(c) ? c : typeof c.values === 'function' ? [...c.values()] : typeof c[Symbol.iterator] === 'function' ? [...c] : []);

function isAppreciationMessage(message) {
  if (!message?.author?.bot) return false;
  const content = message.content || '';
  if (!content.includes('Appreciation for updating your daily progress') || !content.includes('awarded')) return false;
  const p = istParts(new Date());
  return [`${Number(p.month)}/${Number(p.day)}/${p.year}`, `${p.month}/${p.day}/${p.year}`].some((d) => content.includes(d));
}

async function resolveAppreciationTarget(message, pair, channelHint) {
  const tracked = pair.trackedMembers || [];
  const mentions = message.mentions?.users;
  try {
    const found = mentions?.find ? mentions.find((u) => tracked.includes(u.id)) : values(mentions).find((u) => tracked.includes(u.id));
    if (found) return found.id;
  } catch { /* try thread owner next */ }
  const channel = channelHint || message.channel;
  if (channel?.ownerId && tracked.includes(channel.ownerId) && (typeof channel.isThread !== 'function' || channel.isThread())) return channel.ownerId;
  const refId = message.reference?.messageId;
  if (refId) for (const source of [channel, message.channel]) {
    if (!source?.messages?.fetch) continue;
    try {
      const ref = await source.messages.fetch(refId);
      if (ref?.author?.id && tracked.includes(ref.author.id)) return ref.author.id;
    } catch { /* try next source */ }
  }
  return null;
}

async function creditMessage(message, pair, channelHint) {
  if (!message?.author || !pair) return false;
  if (message.author.bot) {
    const target = isAppreciationMessage(message) ? await resolveAppreciationTarget(message, pair, channelHint) : null;
    if (!target) return false;
    console.log(`[ProgressReminder] Appreciation credit: user ${target} in ${pair.communityProgressChannelId}`);
    await state.markPosted(pair, target);
    return true;
  }
  if ((pair.trackedMembers || []).includes(message.author.id)) { await state.markPosted(pair, message.author.id); return true; }
  return false;
}

const registeredClients = new WeakSet();
function registerMessageListener(client) {
  if (!client?.on) { console.warn('[ProgressReminder] tracker: client has no .on - listener not registered'); return; }
  if (registeredClients.has(client)) return;
  registeredClients.add(client);
  client.on('messageCreate', async (message) => {
    try {
      const pair = featureConfig.getPairs().find((p) => p.communityProgressChannelId === message.channel?.id || p.communityProgressChannelId === message.channel?.parentId);
      if (pair) await creditMessage(message, pair, message.channel);
    } catch (err) { console.error('[ProgressReminder] messageCreate handler failed:', err.message); }
  });
  console.log('[ProgressReminder] Live message tracker registered');
}

// Paginate backwards in 100s until before IST midnight. Returns credited count.
async function scanMessages(target, pair, midnightMs) {
  let count = 0; let before = null;
  for (let page = 0; page < 50; page++) {
    const options = { limit: 100 };
    if (before) options.before = before;
    const list = values(await target.messages.fetch(options));
    if (!list.length) break;
    let stop = false; let lastId = null;
    for (const message of list) {
      lastId = message.id;
      if ((message.createdTimestamp ?? Infinity) < midnightMs) { stop = true; break; }
      if (await creditMessage(message, pair, target)) count++;
    }
    if (stop || !lastId || list.length < 100) break;
    before = lastId;
  }
  return count;
}

async function scanToday(client, pair) {
  const channelId = pair?.communityProgressChannelId;
  if (!channelId || !(pair.trackedMembers || []).length) { console.log('[ProgressReminder] scanToday skipped: missing channel or tracked members'); return 0; }
  let channel;
  try { channel = await client.channels.fetch(channelId); } catch (err) { console.warn(`[ProgressReminder] scanToday skipped, channel ${channelId} unfetchable:`, err.message); return 0; }
  if (!channel) { console.warn(`[ProgressReminder] scanToday skipped, channel ${channelId} not found`); return 0; }
  const midnightMs = Date.parse(`${istDateString()}T00:00:00+05:30`);
  try {
    const isForum = channel.type === 15 || channel.type === 'GuildForum' || (typeof channel.isThreadOnly === 'function' && channel.isThreadOnly() && channel.threads);
    if (isForum && channel.threads) {
      const seen = new Set(); let total = 0;
      const { threads: active } = await channel.threads.fetchActive();
      for (const thread of values(active)) { if (!seen.has(thread.id)) { seen.add(thread.id); total += await scanMessages(thread, pair, midnightMs); } }
      try {
        const { threads: archived } = await channel.threads.fetchArchived({ limit: 100 });
        for (const thread of values(archived)) {
          if (!seen.has(thread.id) && (thread.archiveTimestamp ?? thread.createdTimestamp ?? 0) >= midnightMs) { seen.add(thread.id); total += await scanMessages(thread, pair, midnightMs); }
        }
      } catch (err) { console.warn('[ProgressReminder] Archived thread fetch failed:', err.message); }
      console.log(`[ProgressReminder] scanToday forum ${channelId}: ${total} credited message(s)`);
      return total;
    }
    if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) { console.warn(`[ProgressReminder] scanToday skipped, channel ${channelId} not text/forum (type ${channel.type})`); return 0; }
    const total = await scanMessages(channel, pair, midnightMs);
    console.log(`[ProgressReminder] scanToday ${channelId}: ${total} credited message(s)`);
    return total;
  } catch (err) { console.error(`[ProgressReminder] scanToday failed for ${channelId}:`, err.message); return 0; }
}

async function loadTodayProgress(client) { for (const pair of featureConfig.getPairs()) await scanToday(client, pair); }
module.exports = { registerMessageListener, register: registerMessageListener, scanToday, loadTodayProgress, isAppreciationMessage };
