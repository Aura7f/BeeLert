// Resolve who changed a VC status from Discord audit logs. Never guesses:
// returns null ("Unknown" to the reader) unless a matching entry is in window.
const { AuditLogEvent, PermissionFlagsBits } = require('discord.js');
// TODO(owner): audit correlation window lives at config.vcStatusTracker.auditWindowSec.
const rootConfig = require('../../config');

async function resolveActor(guild, channelId, action, changeTimestamp = Date.now()) {
  try {
    if (!guild || typeof guild.fetchAuditLogs !== 'function' || !channelId) return null;

    const me = guild.members?.me || (typeof guild.members?.fetchMe === 'function'
      ? await guild.members.fetchMe().catch(() => null) : null);
    if (me?.permissions?.has && !me.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;

    const windowMs = (Number(rootConfig.vcStatusTracker?.auditWindowSec) || 15) * 1000;
    const create = AuditLogEvent?.VoiceChannelStatusCreate;
    const del = AuditLogEvent?.VoiceChannelStatusDelete;
    const types = (action === 'cleared' ? [del, create] : [create, del]).filter((t) => t != null);

    for (const type of types) {
      const logs = await guild.fetchAuditLogs({ type, limit: 3 }).catch(() => null);
      for (const entry of logs?.entries?.values?.() || []) {
        const targetId = entry.targetId || entry.target?.id;
        if (String(targetId) !== String(channelId)) continue;
        const entryTime = entry.createdTimestamp || (entry.createdAt ? new Date(entry.createdAt).getTime() : 0);
        if (Math.abs(changeTimestamp - entryTime) > windowMs || !entry.executor) continue;
        const ex = entry.executor;
        return { id: ex.id, tag: ex.tag || ex.username || `User ${ex.id}`, mention: `<@${ex.id}>` };
      }
    }
  } catch (err) {
    console.warn('[VCStatus] resolveActor failed:', err.message);
  }
  return null;
}

module.exports = { resolveActor };
