// VC status tracker engine: cache -> diff -> dedup -> audit actor -> log embed.
// Config points (TODO(owner)): config.vcStatusTracker.{enabled,channelIds,auditWindowSec,dedupWindowMs}.
const rootConfig = require('../../config');
const { diffStatus } = require('./parser');
const { resolveActor } = require('./audit');
const logger = require('./logger');

const statusCache = new Map(); // channelId -> status string | null
const dedupCache = new Set(); // FIFO, capped at 500

const cfg = () => rootConfig.vcStatusTracker || {};
const monitoredIds = () => new Set((cfg().channelIds || []).map(String));
const isMonitored = (id) => Boolean(id) && monitoredIds().has(String(id));

function isDuplicate(key) {
  if (dedupCache.has(key)) return true;
  dedupCache.add(key);
  while (dedupCache.size > 500) dedupCache.delete(dedupCache.values().next().value);
  return false;
}

// Accepts every packet shape seen in the wild:
//  - ws.on payload:            { channel_id, guild_id, status }
//  - raw gateway packet:       { t: 'VOICE_CHANNEL_STATUS_UPDATE', d: {...} }
//  - v1-style raw payload:     { d: { id, status } }
//  - direct call:              { channelId, guildId, status }
function normalizePacket(packet) {
  const d = packet?.d && typeof packet.d === 'object' ? packet.d : (packet || {});
  return {
    channelId: d.channel_id || d.channelId || d.id || null,
    guildId: d.guild_id || d.guildId || null,
    newStatus: d.status ?? '',
  };
}

async function handleStatusChange(client, packet) {
  try {
    if (packet?.t && packet.t !== 'VOICE_CHANNEL_STATUS_UPDATE') return { processed: false, reason: 'not a status update' };
    // TODO(owner): enable switch at config.vcStatusTracker.enabled.
    if (!cfg().enabled) return { processed: false, reason: 'disabled' };

    const { channelId, guildId, newStatus } = normalizePacket(packet);
    if (!channelId || !isMonitored(channelId)) return { processed: false, reason: 'channel not monitored', channelId };

    const oldStatus = statusCache.has(String(channelId)) ? statusCache.get(String(channelId)) : null;
    const diff = diffStatus(oldStatus, newStatus);
    if (diff.action === 'unchanged') return { processed: false, reason: 'unchanged', channelId };

    const windowMs = Number(cfg().dedupWindowMs) || 5000;
    const dedupKey = `${channelId}:${diff.action}:${oldStatus || ''}->${newStatus || ''}:${Math.floor(Date.now() / windowMs)}`;
    if (isDuplicate(dedupKey)) return { processed: false, duplicate: true, channelId };

    let channel = null;
    try { channel = await client?.channels?.fetch(String(channelId)); } catch { channel = null; }
    const guild = channel?.guild || (guildId ? client?.guilds?.cache?.get(guildId) : null) || null;

    const actor = await resolveActor(guild, String(channelId), diff.action);
    const logResult = await logger.send(client, { guild, channel, actor, diff, oldStatus: oldStatus || null, newStatus: newStatus || null });

    statusCache.set(String(channelId), newStatus ? String(newStatus) : null);
    return { processed: true, channelId, diff, actor, logResult };
  } catch (err) {
    console.error('[VCStatus] handleStatusChange failed:', err.message);
    return { processed: false, error: err.message };
  }
}

module.exports = {
  handleStatusChange,
  statusCache,
  dedupCache,
  getStatusCache: () => statusCache,
  isMonitored,
  normalizePacket,
};
