// Sends the VC-status audit embed to the configured log channel, after
// validating destination server + bot permissions. Never sends elsewhere.
const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
// TODO(owner): log destination lives at config.vcStatusTracker.{logServerId,logChannelId}.
const rootConfig = require('../../config');

const STYLES = {
  created: { color: 0x10b981, title: '🟢 Status Set' },
  edited: { color: 0x3b82f6, title: '✏️ Status Edited' },
  cleared: { color: 0xef4444, title: '🗑️ Status Cleared' },
  blocked: { color: 0xf59e0b, title: '🚫 Unauthorized Status Change' },
};

const asList = (...vals) => vals.find(Array.isArray) || [];

function buildStatusEmbed({ channel, channelId, channelName, actor, diff, oldStatus, newStatus, blocked = false, verification = null, reverted = null, revertError = null, timestamp = Date.now() }) {
  const action = diff?.action || 'edited';
  const style = blocked ? STYLES.blocked : (STYLES[action] || STYLES.edited);
  const id = channelId || channel?.id || '';
  const name = channelName || (typeof channel === 'object' ? channel?.name : null) || 'Voice Channel';
  const unix = Math.floor(timestamp / 1000);

  const added = asList(diff?.emojiAdded, diff?.emojis?.added);
  const removed = asList(diff?.emojiRemoved, diff?.emojis?.removed);
  const unchanged = asList(diff?.emojiUnchanged, diff?.emojis?.unchanged);
  const emojiLines = [];
  if (added.length) emojiLines.push(`➕ **Added:** ${added.join(' ')}`);
  if (removed.length) emojiLines.push(`➖ **Removed:** ${removed.join(' ')}`);
  if (unchanged.length) emojiLines.push(`**Unchanged:** ${unchanged.join(' ')}`);

  const actorText = actor && typeof actor === 'object' && actor.mention
    ? `${actor.mention} (\`${actor.tag}\`)`
    : '`Unknown` *(not verified via audit logs)*';

  const fields = [
    { name: 'Voice Channel', value: id ? `<#${id}> (\`${name}\`)` : `\`${name}\``, inline: true },
    { name: 'Verified Actor', value: actorText, inline: true },
    { name: 'Time', value: `<t:${unix}:R>`, inline: true },
    { name: 'Previous Status', value: oldStatus ? `\`\`\`\n${oldStatus}\n\`\`\`` : '*None*', inline: false },
    { name: 'New Status', value: newStatus ? `\`\`\`\n${newStatus}\n\`\`\`` : '*None (cleared)*', inline: false },
    { name: 'Emoji Changes', value: emojiLines.length ? emojiLines.join('\n') : 'None', inline: false },
  ];
  if (blocked) {
    const verificationText = verification === 'non-clan'
      ? '🚫 Not a clan member (not in DB)'
      : '⚠️ Unverified actor';
    const actionText = verification === 'non-clan'
      ? (reverted ? '↩️ Reverted to previous status' : `❌ Revert failed${revertError ? `: ${revertError}` : ''}`)
      : 'Logged only — not reverted (actor unverified)';
    fields.push(
      { name: 'Verification', value: verificationText, inline: true },
      { name: 'Action Taken', value: actionText, inline: true },
    );
  }

  return new EmbedBuilder()
    .setColor(style.color)
    .setTitle(style.title)
    .setTimestamp(new Date(timestamp))
    .addFields(fields);
}

async function send(client, data = {}) {
  try {
    if (!client) return { sent: false, error: 'client not provided' };
    const cfg = rootConfig.vcStatusTracker || {};
    // TODO(owner): destination config points — logChannelId / logServerId.
    if (!cfg.logChannelId) { console.error('[VCStatus] logChannelId not configured, skipping log'); return { sent: false, error: 'log channel not configured' }; }

    let dest = null;
    try { dest = await client.channels.fetch(cfg.logChannelId); } catch { dest = null; }
    if (!dest) { console.error(`[VCStatus] Log channel ${cfg.logChannelId} not found`); return { sent: false, error: 'log channel not found' }; }
    if (!dest.guild || dest.guild.id !== cfg.logServerId) {
      console.error(`[VCStatus] Log channel guild ${dest.guild?.id || 'none'} != logServerId ${cfg.logServerId}, aborting`);
      return { sent: false, error: 'log server mismatch' };
    }

    const me = dest.guild.members?.me || (typeof dest.guild.members?.fetchMe === 'function'
      ? await dest.guild.members.fetchMe().catch(() => null) : null);
    const perms = me && typeof dest.permissionsFor === 'function' ? dest.permissionsFor(me) : null;
    if (perms) {
      for (const [flag, label] of [[PermissionFlagsBits.ViewChannel, 'ViewChannel'], [PermissionFlagsBits.SendMessages, 'SendMessages'], [PermissionFlagsBits.EmbedLinks, 'EmbedLinks']]) {
        if (flag != null && !perms.has(flag)) { console.error(`[VCStatus] Missing ${label} in log channel`); return { sent: false, missingPermission: label }; }
      }
    }

    const sent = await dest.send({ embeds: [buildStatusEmbed(data)] });
    return { sent: true, messageId: sent?.id || null };
  } catch (err) {
    console.error('[VCStatus] send failed:', err.message);
    return { sent: false, error: err.message };
  }
}

module.exports = { send, sendLog: send, buildStatusEmbed };
