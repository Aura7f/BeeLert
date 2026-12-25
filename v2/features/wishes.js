// Birthday wishes (daily 07:00 IST) + festival wishes (daily 08:00 IST),
// AI-generated text. Festival calendar (festivals table, DATE column) is
// refreshed every Jan 2 (and at startup when the year is stale) via AI.
const cron = require('node-cron');
const ai = require('../ai');
const config = require('../config');
const db = require('../db');
const { istParts, todayMMDD } = require('../lib/time');

let clientRef = null;
const FIXED_FESTIVALS = ['New Year', 'Republic Day', 'Independence Day', 'Christmas', 'Tamil New Year', 'Puthandu', 'Pongal'];
const toDDMM = (isoDate) => isoDate.slice(5).split('-').reverse().join('/'); // YYYY-MM-DD -> DD/MM
const toISODate = (ddmm, year) => {
  const [d, m] = ddmm.split('/').map((s) => s.padStart(2, '0'));
  return `${year}-${m}-${d}`;
};

function parseJsonArray(text) {
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end < 0) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}
function parseJsonObject(text) {
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < 0) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

// ---------- DB helpers ----------
async function listBirthdays() {
  const c = db.getClient();
  if (!c) return [];
  const { data, error } = await c.from('birthdays').select('discord_user_id,name,month_day').order('month_day');
  if (error) { console.warn('[Wishes] birthdays query:', error.message); return []; }
  return data || [];
}
async function birthdaysToday() {
  const mmdd = todayMMDD();
  return (await listBirthdays()).filter((b) => b.month_day === mmdd);
}
async function festivalsForYear(year) {
  const c = db.getClient();
  if (!c) return [];
  const { data, error } = await c.from('festivals')
    .select('id,name,festival_date,emoji,type,year').eq('year', year).order('festival_date');
  if (error) { console.warn('[Wishes] festivals query:', error.message); return []; }
  return data || [];
}
async function festivalYearFetched(year) {
  const c = db.getClient();
  if (!c) return false;
  const { data } = await c.from('festival_updates').select('year').eq('year', year).maybeSingle();
  return Boolean(data);
}
async function updateFestivalDate(id, isoDate) {
  const c = db.getClient();
  if (!c) return;
  await c.from('festivals').update({ festival_date: isoDate }).eq('id', id);
}

// ---------- festival calendar refresh ----------
const FESTIVAL_PROMPTS = (year) => [
  `List exact dates for these Tamil Nadu festivals in ${year}. Return ONLY JSON array, no markdown:
1. New Year (01/01) 2. Pongal (14/01) 3. Republic Day (26/01) 4. Thaipusam 5. Maha Shivaratri 6. Holi 7. Ramadan Start 8. Good Friday 9. Easter Sunday 10. Tamil New Year (14/04) 11. Eid ul-Fitr 12. Akshaya Tritiya 13. Vaigasi Visakam
Format: [{"name":"..","date":"DD/MM","emoji":"🎉","type":"hindu/muslim/christian/global"}]
Use: 🌾Pongal 🕉️Hindu 🌙Muslim ✝️Christian 🎆NewYear 🇮🇳National`,
  `List exact dates for these Tamil Nadu festivals in ${year}. Return ONLY JSON array, no markdown:
1. Eid ul-Adha 2. Muharram 3. Independence Day (15/08) 4. Aadi Perukku 5. Onam 6. Krishna Jayanthi 7. Vinayagar Chaturthi 8. Milad-un-Nabi 9. Navaratri Start 10. Ayudha Puja 11. Dussehra 12. Diwali 13. Karthigai Deepam 14. Christmas (25/12)
Format: [{"name":"..","date":"DD/MM","emoji":"🎉","type":"hindu/muslim/christian/global"}]
Use: 🪔Diwali 🐘Ganesh 🏹Dussehra 🔥Karthigai 🌙Muslim 🌼Onam 🎄Christmas 🇮🇳National`,
];

async function fetchAndStoreFestivals(year) {
  const c = db.getClient();
  if (!c || !ai.isConfigured()) { console.log('[Wishes] Festival refresh skipped (DB/AI not configured)'); return false; }
  console.log(`[Wishes] Fetching ${year} festival dates via AI...`);
  try {
    const all = [];
    for (const prompt of FESTIVAL_PROMPTS(year)) {
      const parsed = parseJsonArray(await ai.ask(prompt, null, 1500));
      if (Array.isArray(parsed)) all.push(...parsed);
    }
    const rows = all
      .filter((f) => f?.name && /^\d{1,2}\/\d{1,2}$/.test(f.date || ''))
      .map((f) => ({
        name: f.name, festival_date: toISODate(f.date, year),
        emoji: f.emoji || '🎉', type: (f.type || 'global').toLowerCase(), year,
      }));
    if (!rows.length) { console.error('[Wishes] No festival data received'); return false; }
    await c.from('festivals').delete().eq('year', year);
    const { error } = await c.from('festivals').insert(rows);
    if (error) throw error;
    await c.from('festival_updates').upsert({ year, source: 'ai-fetch', fetched_at: new Date().toISOString() }, { onConflict: 'year' });
    console.log(`[Wishes] Stored ${rows.length} festivals for ${year}`);
    return true;
  } catch (err) {
    console.error('[Wishes] Festival refresh failed:', err.message);
    return false;
  }
}

async function ensureFestivalYear(year) {
  if (await festivalYearFetched(year)) return true;
  return fetchAndStoreFestivals(year);
}

// Lunar festivals can shift: ask AI for the exact date this year before posting.
async function verifyFestivalDate(festival, todayDDMM, year) {
  const storedDDMM = toDDMM(festival.festival_date);
  if (FIXED_FESTIVALS.some((f) => festival.name.toLowerCase().includes(f.toLowerCase()))) {
    return { isToday: storedDDMM === todayDDMM, correctISO: null };
  }
  try {
    const prompt = `What is the EXACT date of ${festival.name} in ${year}? Islamic/Hindu lunar festivals shift each year. Return ONLY JSON: {"correctDate":"DD/MM"} with real numbers, no other text.`;
    const parsed = parseJsonObject(await ai.ask(prompt));
    const correct = parsed?.correctDate;
    if (correct && /^\d{1,2}\/\d{1,2}$/.test(correct)) {
      const [d, m] = correct.split('/').map((s) => s.padStart(2, '0'));
      return { isToday: `${m}-${d}` === todayMMDD(), correctISO: `${year}-${m}-${d}` };
    }
  } catch { /* fall through to stored date */ }
  return { isToday: storedDDMM === todayDDMM, correctISO: null };
}

// ---------- wish posting ----------
async function generalChannel() {
  if (!clientRef) return null;
  return clientRef.channels.fetch(config.generalChannelId).catch(() => clientRef.channels.cache.get(config.generalChannelId) || null);
}

async function runBirthdayWishes(client, channelOverride) {
  clientRef = client || clientRef;
  const channel = channelOverride || (await generalChannel());
  if (!channel) return 0;
  const today = await birthdaysToday();
  let posted = 0;
  for (const b of today) {
    let wish;
    try {
      wish = await ai.ask(
        `Write a short, warm birthday wish (under 150 words) for ${b.name || 'our friend'} in our Discord community. Friendly tone, one or two emojis. Return only the wish text.`,
      );
    } catch {
      wish = `🎂 Happy Birthday ${b.name || ''}! Wishing you a great year ahead 🎉`;
    }
    await channel.send(`<@${b.discord_user_id}> ${wish}`).catch((e) => console.warn('[Wishes] birthday send:', e.message));
    posted++;
  }
  if (posted) console.log(`[Wishes] Posted ${posted} birthday wish(es)`);
  return posted;
}

async function runFestivalWishes(client, channelOverride) {
  clientRef = client || clientRef;
  const channel = channelOverride || (await generalChannel());
  if (!channel) return 0;
  const year = Number(istParts().year);
  const todayDDMM = todayMMDD();
  let posted = 0;
  for (const festival of await festivalsForYear(year)) {
    const { isToday, correctISO } = await verifyFestivalDate(festival, todayDDMM, year);
    if (correctISO && correctISO !== festival.festival_date) await updateFestivalDate(festival.id, correctISO);
    if (!isToday) continue;
    let wish;
    try {
      wish = await ai.ask(
        `Write a short festive greeting (under 150 words) for ${festival.name} (${festival.type}). Warm, inclusive community tone, one or two emojis. Return only the greeting text.`,
      );
    } catch {
      wish = `${festival.emoji} Happy ${festival.name}!`;
    }
    await channel.send(`<@&${config.clanRoleId}> ${festival.emoji} ${wish}`).catch((e) => console.warn('[Wishes] festival send:', e.message));
    posted++;
  }
  if (posted) console.log(`[Wishes] Posted ${posted} festival wish(es)`);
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
  cron.schedule('0 8 * * *', () => runFestivalWishes(client).catch((e) => console.error('[Wishes] festival cron:', e.message)), { timezone: 'Asia/Kolkata' });
  cron.schedule('0 6 2 1 *', () => {
    const year = Number(istParts().year);
    ensureFestivalYear(year).catch((e) => console.error('[Wishes] yearly refresh:', e.message));
  }, { timezone: 'Asia/Kolkata' });
  const year = Number(istParts().year);
  setTimeout(() => ensureFestivalYear(year).catch(() => {}), 3000).unref?.();
  setTimeout(() => runBirthdayWishes(client).catch(() => {}), 5000).unref?.();
  setTimeout(() => runFestivalWishes(client).catch(() => {}), 7000).unref?.();
  console.log('[Wishes] Birthday (07:00) + festival (08:00) schedulers started');
}

module.exports = { init, runBirthdayWishes, runFestivalWishes, checkBirthdays, listBirthdays, ensureFestivalYear };
