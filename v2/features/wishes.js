// Birthday wishes (daily 07:00 IST) + festival wishes (daily 06:00 IST).
// No AI here (AI is used only by AI chat): greetings are templates and
// festival dates come from the bot.festivals table (seeded via portal DB).
// Birthdays live on the Auraa user row (users.birthday + users.discord_user_id,
// migration 08_birthday_festivals.sql); the legacy standalone birthdays table
// is only a fallback when the users query errors or returns nothing yet.
const cron = require('node-cron');
const config = require('../config');
const db = require('../db');
const { istDateString, todayMMDD } = require('../lib/time');

let clientRef = null;

async function listBirthdays() {
  const c = db.getClient();
  if (!c) return [];
  // Primary source: birthday + discord_user_id columns on Auraa public.users.
  let usersRes = await c.from('users')
    .select('discord_user_id,display_name,birthday,avatar_url,birthday_pic_url')
    .not('birthday', 'is', null)
    .not('discord_user_id', 'is', null);
  if (usersRes.error && /birthday_pic_url/.test(usersRes.error.message || '')) {
    usersRes = await c.from('users')
      .select('discord_user_id,display_name,birthday,avatar_url')
      .not('birthday', 'is', null)
      .not('discord_user_id', 'is', null);
  }
  if (!usersRes.error && usersRes.data && usersRes.data.length) {
    return usersRes.data
      .filter((r) => r.birthday && r.discord_user_id)
      .map((r) => ({
        discord_user_id: r.discord_user_id,
        name: r.display_name || '',
        month_day: String(r.birthday).slice(5, 10), // YYYY-MM-DD -> MM-DD
        avatar_url: r.avatar_url || '',
        birthday_pic_url: r.birthday_pic_url || '',
      }))
      .sort((a, b) => a.month_day.localeCompare(b.month_day));
  }
  if (usersRes.error) {
    console.warn('[Wishes] users birthday query:', usersRes.error.message, '- falling back to legacy birthdays table');
  }
  // Legacy fallback: standalone birthdays table (pre-migration-08 shape).
  const { data, error } = await c.from('birthdays').select('discord_user_id,name,month_day').order('month_day');
  if (error) { console.warn('[Wishes] birthdays query:', error.message); return []; }
  return data || [];
}

async function festivalsToday() {
  const c = db.getClient();
  if (!c) return [];
  let { data, error } = await c.from('festivals')
    .select('id,name,festival_date,emoji,type,year,pic_url').eq('festival_date', istDateString());
  if (error && /pic_url/.test(error.message || '')) {
    ({ data, error } = await c.from('festivals')
      .select('id,name,festival_date,emoji,type,year').eq('festival_date', istDateString()));
  }
  if (error) { console.warn('[Wishes] festivals query:', error.message); return []; }
  return data || [];
}

async function generalChannel() {
  if (!clientRef) return null;
  return clientRef.channels.fetch(config.generalChannelId).catch(() => clientRef.channels.cache.get(config.generalChannelId) || null);
}

async function runBirthdayWishes(client, channelOverride) {
  clientRef = client || clientRef;
  const channel = channelOverride || (await generalChannel());
  if (!channel) return 0;
  const mmdd = todayMMDD();
  const today = (await listBirthdays()).filter((b) => b.month_day === mmdd);
  let posted = 0;
  for (const b of today) {
    const wish = `🎂 Happy Birthday ${b.name || ''}! Wishing you a great year ahead 🎉`;
    const payload = { content: `<@${b.discord_user_id}> ${wish}` };
    if (b.birthday_pic_url) payload.files = [b.birthday_pic_url];
    await channel.send(payload).catch((e) => console.warn('[Wishes] birthday send:', e.message));
    posted++;
  }
  if (posted) console.log(`[Wishes] Posted ${posted} birthday wish(es)`);
  return posted;
}

// Festival wish channels: FESTIVAL_CHANNEL_ID(S) list (multi-channel
// allowed), falling back to the general CHANNEL_ID when unset. Deduped;
// unfetchable channels are skipped (one bad ID never blocks the rest).
async function festivalChannels() {
  if (!clientRef) return [];
  const configured = config.festivalChannelIds?.length ? config.festivalChannelIds : [config.generalChannelId];
  const ids = [...new Set(configured.map((id) => String(id).trim()).filter(Boolean))];
  const channels = [];
  for (const id of ids) {
    const ch = await clientRef.channels.fetch(id).catch(() => clientRef.channels.cache?.get?.(id) || null);
    if (ch) channels.push(ch);
  }
  return channels;
}

async function runFestivalWishes(client, channelOverride) {
  clientRef = client || clientRef;
  const festivals = await festivalsToday();
  if (!festivals.length) return 0;
  const channels = channelOverride ? [channelOverride] : await festivalChannels();
  if (!channels.length) return 0;
  let posted = 0;
  for (const f of festivals) {
    const emoji = f.emoji || '🎉';
    for (const channel of channels) {
      const payload = { content: `${emoji} Happy ${f.name}!\n\nWishing everyone a wonderful ${f.name} 🎉` };
      if (f.pic_url) payload.files = [f.pic_url];
      try { await channel.send(payload); posted++; }
      catch (e) { console.warn('[Wishes] festival send:', e.message); }
    }
  }
  if (posted) console.log(`[Wishes] Posted ${posted} festival wish(es) across ${channels.length} channel(s)`);
  return posted;
}

// !checkbirthday handler: post today's wishes, otherwise list stored birthdays.
async function checkBirthdays(client, channel) {
  const posted = await runBirthdayWishes(client, channel);
  if (posted) return;
  const all = await listBirthdays();
  if (!all.length) { await channel.send('🎂 No birthdays stored yet.'); return; }
  const lines = all.map((b) => `• <@${b.discord_user_id}>${b.name ? ` (${b.name})` : ''} — ${b.month_day}`).join('\n');
  await channel.send(`🎂 **Stored birthdays** (none today):\n${lines}`);
}

function init(client) {
  clientRef = client;
  cron.schedule('0 7 * * *', () => runBirthdayWishes(client).catch((e) => console.error('[Wishes] birthday cron:', e.message)), { timezone: 'Asia/Kolkata' });
  cron.schedule('0 6 * * *', () => runFestivalWishes(client).catch((e) => console.error('[Wishes] festival cron:', e.message)), { timezone: 'Asia/Kolkata' });
  setTimeout(() => runBirthdayWishes(client).catch(() => {}), 5000).unref?.();
  setTimeout(() => runFestivalWishes(client).catch(() => {}), 7000).unref?.();
  console.log('[Wishes] Birthday (07:00) + festival (06:00) schedulers started (DB dates, template greetings)');
}

module.exports = { init, runBirthdayWishes, runFestivalWishes, checkBirthdays, listBirthdays };
