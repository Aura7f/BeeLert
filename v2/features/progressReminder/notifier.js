// First/second reminders are per-user DMs; inactive is one consolidated
// post in the clan channel (never the community server).
const state = require('./state');

async function dmReminder(client, pair, type) {
  const tracked = pair?.trackedMembers || [];
  if (!tracked.length) return;
  const channelId = pair.communityProgressChannelId;
  try {
    const posted = await state.getPostedMembersToday(pair);
    const missing = tracked.filter((id) => !posted.has(id));
    if (!missing.length) { console.log(`[ProgressReminder] ${type} reminder: everyone posted for ${channelId}`); return; }
    const text = type === 'first'
      ? `Hello!\n\nYou haven't posted your daily progress today yet.\n\nPlease submit it in <#${channelId}>.\n\nThank you!`
      : `Hello!\n\nFinal reminder: you still haven't posted your daily progress today.\n\nPlease submit it in <#${channelId}> before the day ends.\n\nThank you!`;
    for (const userId of missing) {
      let already = false;
      try { already = await state.isReminded(pair, userId, type); } catch { /* treat as not reminded */ }
      if (already) continue;
      try {
        const user = await client.users.fetch(userId);
        await user.send(text);
        console.log(`[ProgressReminder] ${type} DM sent to ${userId}`);
      } catch (err) { console.warn(`[ProgressReminder] ${type} DM failed for ${userId}:`, err.message); }
      await state.markReminded(pair, userId, type); // even on DM failure: no retry loop
    }
  } catch (err) { console.error(`[ProgressReminder] ${type} reminder failed:`, err.message); }
}
const runFirstReminder = (client, pair) => dmReminder(client, pair, 'first');
const runSecondReminder = (client, pair) => dmReminder(client, pair, 'second');

// Write target must be a text channel outside the community server and
// never the community progress channel itself.
async function validatedClanChannel(client, pair) {
  try {
    if (!pair.clanReminderChannelId || pair.clanReminderChannelId === pair.communityProgressChannelId) {
      console.error('[ProgressReminder] SAFETY BLOCKED: clan channel missing or equals community progress channel'); return null;
    }
    const channel = await client.channels.fetch(pair.clanReminderChannelId);
    if (!channel || (typeof channel.isTextBased === 'function' && !channel.isTextBased())) {
      console.error('[ProgressReminder] Clan channel not found or not text-based:', pair.clanReminderChannelId); return null;
    }
    const guildId = channel.guildId || channel.guild?.id;
    if (guildId && pair.communityServerId && guildId === pair.communityServerId) {
      console.error('[ProgressReminder] SAFETY BLOCKED: clan channel is inside the community server (read-only)'); return null;
    }
    if (channel.id === pair.communityProgressChannelId) { console.error('[ProgressReminder] SAFETY BLOCKED: clan channel id equals progress channel id'); return null; }
    return channel;
  } catch (err) { console.error('[ProgressReminder] Clan channel validation failed:', err.message); return null; }
}

async function runInactiveAlert(client, pair) {
  if (!(pair?.trackedMembers || []).length) return;
  try {
    const inactive = await state.getInactiveMembers(pair);
    if (!inactive.length) { console.log('[ProgressReminder] inactive alert: no members missed 2 consecutive days'); return; }
    const toAlert = [];
    for (const userId of inactive) if (!(await state.isReminded(pair, userId, 'inactive'))) toAlert.push(userId);
    if (!toAlert.length) { console.log('[ProgressReminder] inactive alert: already sent today for all inactive members'); return; }
    const channel = await validatedClanChannel(client, pair);
    if (!channel) return;
    await channel.send(`**Inactive Member Alert**\n\nThese members have missed their daily progress for 2 consecutive days:\n\n${toAlert.map((id) => `<@${id}>`).join('\n')}\n\nPlease check in with them.`);
    console.log(`[ProgressReminder] inactive alert posted in ${pair.clanReminderChannelId} for ${toAlert.length} member(s)`);
    for (const userId of toAlert) await state.markReminded(pair, userId, 'inactive');
  } catch (err) { console.error('[ProgressReminder] inactive alert failed:', err.message); }
}
module.exports = { runFirstReminder, runSecondReminder, runInactiveAlert, validatedClanChannel };
