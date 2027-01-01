// New-member welcome: tag the user in the welcome channel. (No auto role.)
// Picture rotation: public.welcome_pictures rows are shown one after another
// (least-recently-shown first via last_shown_at), so consecutive joins cycle
// through the stored URLs. Falls back to text-only welcome if the DB/table
// is unavailable or no active picture is configured.
const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const db = require('../db');

function getDb() { try { return db.isConfigured() ? db.getClient() : null; } catch { return null; } }

async function fetchNextWelcomePic() {
  const c = getDb();
  if (!c) return null;
  const { data, error } = await c.from('welcome_pictures')
    .select('id,pic_url')
    .eq('is_active', true)
    .neq('pic_url', '')
    .order('last_shown_at', { ascending: true, nullsFirst: true })
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) { console.warn('[Welcome] welcome_pictures query:', error.message); return null; }
  if (!data?.pic_url) return null;
  const { error: updErr } = await c.from('welcome_pictures')
    .update({ last_shown_at: new Date().toISOString() })
    .eq('id', data.id);
  if (updErr) console.warn('[Welcome] last_shown_at update:', updErr.message);
  return data.pic_url;
}

// Serialize picks in-process so back-to-back joins don't get the same picture.
let rotationChain = Promise.resolve();
function nextWelcomePic() {
  const task = rotationChain.then(fetchNextWelcomePic);
  rotationChain = task.catch(() => {});
  return task;
}

function buildWelcomePayload(memberId, guildName, pic) {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`👋 Welcome to ${guildName || 'the server'}!`)
    .setDescription(
      "I'm **BeeLert**, your friendly bot — here to help with daily progress, reminders, meetings, and more!\n\n" +
      'Glad to have you here. Post your daily progress in the progress channel, and feel free to ask doubts in chat. 🚀',
    )
    .setFooter({ text: 'BeeLert • Developed by AURA 7F' });
  if (pic) embed.setImage(pic);
  return { content: `<@${memberId}>`, embeds: [embed] };
}

async function resolveWelcomeChannel(client, guild) {
  const ids = (config.welcomeChannelIds?.length ? config.welcomeChannelIds : (config.welcomeChannelId ? [config.welcomeChannelId] : []));
  if (!ids.length) return null;
  let fallback = null;
  for (const id of ids) {
    let channel = guild?.channels?.cache?.get?.(id) || client.channels.cache.get(id) || null;
    if (!channel) channel = await client.channels.fetch(id).catch(() => null);
    if (!channel) continue;
    if (!fallback) fallback = channel;
    if (!guild?.id || channel.guildId === guild.id || channel.guild?.id === guild.id) return channel;
  }
  // Single configured channel keeps old behaviour; multiple channels with no
  // guild match are skipped rather than posting a wrong-server welcome.
  return ids.length === 1 ? fallback : null;
}

function init(client) {
  client.on('guildMemberAdd', async (member) => {
    try {
      if (member.user.bot) return;
      const channel = await resolveWelcomeChannel(client, member.guild);
      if (channel?.send) {
        const pic = await nextWelcomePic().catch(() => null);
        await channel.send(buildWelcomePayload(member.id, member.guild?.name, pic));
      } else if (config.welcomeChannelIds?.length || config.welcomeChannelId) {
        console.warn(`[Welcome] no welcome channel matched guild ${member.guild?.id || '?'} (${member.guild?.name || 'unknown'})`);
      }
    } catch (err) {
      console.error('[Welcome] guildMemberAdd failed:', err.message);
    }
  });
  console.log('[Welcome] listener registered');
}

module.exports = { init, nextWelcomePic, buildWelcomePayload, resolveWelcomeChannel };
