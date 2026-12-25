// Personal daily DM reminders: !reminder guided setup + natural-language
// ("remind me at 9 PM") + pause/resume/change/stop. Persisted in
// daily_reminders (new-portal DB) with a local JSON fallback.
const cron = require('node-cron');
const db = require('../db');
const store = require('../lib/store');
const { istHHMM, istDateString } = require('../lib/time');

const FILE = 'personal-reminders.json';
const DEFAULT_MESSAGE =
  '⏰ **Daily Progress Reminder!**\n\n' +
  'Time to post your daily progress! 📝\n\n' +
  'Head to the server and share what you learned today.\n\n' +
  'Keep the momentum going! 🚀';

const reminders = new Map(); // userId -> {time:'HH:MM', customMessage, active}
const setupStates = new Map(); // userId -> {step:'awaiting_time'|'awaiting_message', time?}
let clientRef = null;
const sentKeys = new Set();

const pad = (n) => String(n).toString().padStart(2, '0');
const display12hr = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const hour = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${hour}:${pad(m)} ${period}`;
};

// ---------- time parsing ----------
function parseTimeText(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  let m = text.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  let hours, minutes = 0, period = null;
  if (m) {
    hours = Number(m[1]); minutes = Number(m[2]); period = m[3]?.toUpperCase() || null;
  } else if ((m = text.match(/(\d{1,2})\s*(am|pm)/i))) {
    hours = Number(m[1]); period = m[2].toUpperCase();
  } else if ((m = text.match(/(?:at|for|around|@|by)\s*(\d{1,2})(?![\d:])\s*$/i)) || (m = text.match(/(?:at|for|around|@|by)\s*(\d{1,2})(?:\s|$)/i))) {
    hours = Number(m[1]);
  } else {
    return null;
  }
  if (hours < 0 || hours > 23 || minutes > 59) return null;
  if (!period && hours <= 12) {
    if (/morning|breakfast/.test(lower)) period = 'AM';
    else if (/evening|night|dinner/.test(lower)) period = 'PM';
    else if (hours >= 1 && hours <= 11) period = 'PM';
  }
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  if (hours > 23) hours -= 12;
  return `${pad(hours)}:${pad(minutes)}`;
}

const REMINDER_KEYWORDS = [
  'remind me', 'set reminder', 'set a reminder', 'daily reminder', 'reminder at',
  'remind at', 'set my reminder', 'create reminder', 'schedule reminder',
  'want a reminder', 'need a reminder', 'can you remind', 'please remind',
  'reminder for', 'remind me to', 'remind me every day', 'remind me daily',
  'set up reminder', 'setup reminder', 'wake me', 'alert me', 'notify me',
  'ping me', 'message me', 'dm me at', 'send me reminder', 'daily ping',
  'everyday reminder', 'remind every day', 'remind daily',
];

function parseReminderRequest(text) {
  const lower = text.toLowerCase();
  if (!REMINDER_KEYWORDS.some((k) => lower.includes(k))) return { isReminderRequest: false };
  const time = parseTimeText(text);
  if (!time) return { isReminderRequest: true, time: null };
  let customMessage = null;
  const patterns = [
    /(?:to|for)\s+(?:post|share|update|submit|do|complete|finish|work on|study|practice|learn)\s+(.+?)(?:\s+at\s+\d|$)/i,
    /(?:with message|message:?|saying|to say)\s*[:\s]?\s*["']?(.+?)["']?$/i,
    /remind(?:er)?\s+(?:me\s+)?(?:to\s+)?["'](.+?)["']/i,
  ];
  for (const p of patterns) {
    const mm = text.match(p);
    if (mm && mm[1] && mm[1].trim().length > 3) { customMessage = mm[1].trim().replace(/\s+at\s+\d{1,2}.*$/i, '').trim(); break; }
  }
  return { isReminderRequest: true, time, customMessage: customMessage?.length > 3 ? customMessage : null };
}

// ---------- persistence ----------
async function load() {
  reminders.clear();
  const local = store.load(FILE, []);
  for (const r of local || []) if (r?.userId) reminders.set(r.userId, r);
  const c = db.getClient();
  if (c) {
    try {
      const { data, error } = await c.from('daily_reminders').select('user_id,time,custom_message,is_active');
      if (error) throw error;
      for (const row of data || []) {
        reminders.set(row.user_id, { userId: row.user_id, time: row.time, customMessage: row.custom_message || null, active: row.is_active !== false });
      }
    } catch (err) { console.warn('[PersonalReminders] DB load failed, local only:', err.message); }
  }
  console.log(`[PersonalReminders] Loaded ${reminders.size} reminder(s)`);
}

async function save(userId) {
  const r = reminders.get(userId);
  store.save(FILE, [...reminders.values()]);
  const c = db.getClient();
  if (!c || !r) return;
  try {
    const { error } = await c.from('daily_reminders').upsert(
      { user_id: userId, time: r.time, custom_message: r.customMessage, is_active: r.active, updated_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    );
    if (error) throw error;
  } catch (err) { console.warn('[PersonalReminders] DB save failed:', err.message); }
}

async function remove(userId) {
  reminders.delete(userId);
  store.save(FILE, [...reminders.values()]);
  const c = db.getClient();
  if (!c) return;
  try { await c.from('daily_reminders').delete().eq('user_id', userId); } catch { /* local already saved */ }
}

// ---------- delivery ----------
async function sendDue() {
  const now = istHHMM();
  const today = istDateString();
  for (const [userId, r] of reminders.entries()) {
    if (!r.active || r.time !== now) continue;
    const key = `${userId}:${today}:${r.time}`;
    if (sentKeys.has(key)) continue;
    sentKeys.add(key);
    try {
      const user = await clientRef.users.fetch(userId).catch(() => clientRef.users.cache.get(userId));
      if (!user) continue;
      await user.send(r.customMessage || DEFAULT_MESSAGE);
      console.log(`[PersonalReminders] Sent to ${user.username} at ${now} IST`);
    } catch (err) { console.warn(`[PersonalReminders] DM failed for ${userId}:`, err.message); }
  }
}

// ---------- DM handling ----------
const ASK_TIME = 'What time works best for you?\n**Examples:** `8:00 PM`, `9 PM`, `21:00`, `8:30 PM`\n\n_(Type `cancel` anytime to stop)_';

async function confirmSet(message, userId, time, customMessage) {
  const existing = reminders.get(userId) || {};
  reminders.set(userId, { userId, time, customMessage: customMessage ?? existing.customMessage ?? null, active: true });
  await save(userId);
  const display = display12hr(time);
  await message.reply(
    `✅ Done! I've set your daily reminder for **${display} IST**.\n\n` +
    (customMessage ? `📝 Custom message: "${customMessage}"\n\n` : `I'll DM you every day to post your progress! `) +
    `Use \`!status\` to check or \`!stop\` to cancel.`,
  );
}

async function handleDM(message) {
  const userId = message.author.id;
  const content = (message.content || '').trim();
  const lower = content.toLowerCase();
  const state = setupStates.get(userId);

  if (state) {
    if (lower === 'cancel' || lower === 'stop' || lower === 'exit') {
      setupStates.delete(userId);
      await message.reply('Reminder setup cancelled. Type `!reminder` anytime to set one up.');
      return true;
    }
    if (state.step === 'awaiting_time') {
      const time = parseTimeText(content);
      if (!time) { await message.reply(`Hmm, I couldn't parse that time.\n${ASK_TIME}`); return true; }
      setupStates.set(userId, { step: 'awaiting_message', time });
      await message.reply('✅ Reminder time set to **' + display12hr(time) + ' IST**.\n\nWant a custom message? Type it now, or `skip` for the default progress reminder.\n_(Type `cancel` to stop)_');
      return true;
    }
    if (state.step === 'awaiting_message') {
      setupStates.delete(userId);
      const custom = lower === 'skip' ? null : content;
      await confirmSet(message, userId, state.time, custom);
      return true;
    }
  }

  if (lower === '!reminder') {
    setupStates.set(userId, { step: 'awaiting_time' });
    await message.reply(`Hi! I can remind you to post your daily progress. 📝\n\n${ASK_TIME}`);
    return true;
  }
  if (lower === '!status') {
    const r = reminders.get(userId);
    await message.reply(r
      ? `⏰ Your reminder: **${display12hr(r.time)} IST** every day\n📝 Message: ${r.customMessage ? `"${r.customMessage}"` : '(default progress reminder)'}\n${r.active ? '✅ Active' : '⏸️ Paused'} — \`!pause\`/\`!resume\`, \`!change time\`, \`!change message\`, \`!stop\``
      : 'You have no reminder set yet. Type `!reminder` or say `remind me at 9 PM`.');
    return true;
  }
  if (lower === '!pause' || lower === '!resume') {
    const r = reminders.get(userId);
    if (!r) { await message.reply('No reminder to ' + lower.slice(1) + '. Type `!reminder` to create one.'); return true; }
    r.active = lower === '!resume';
    await save(userId);
    await message.reply(r.active ? '▶️ Reminder resumed.' : '⏸️ Reminder paused. Type `!resume` to re-enable.');
    return true;
  }
  if (lower === '!change time') {
    setupStates.set(userId, { step: 'awaiting_time' });
    await message.reply(`Sure! ${ASK_TIME}`);
    return true;
  }
  if (lower === '!change message') {
    const r = reminders.get(userId);
    if (!r) { await message.reply('No reminder yet. Type `!reminder` first.'); return true; }
    setupStates.set(userId, { step: 'awaiting_message', time: r.time });
    await message.reply('Type your new custom message, or `skip` for the default.');
    return true;
  }
  if (lower === '!stop') {
    if (!reminders.has(userId)) { await message.reply('You have no reminder to remove.'); return true; }
    await remove(userId);
    await message.reply('🗑️ Daily reminder removed. Type `!reminder` to set a new one.');
    return true;
  }

  // Natural-language request (only when not mid-setup)
  const parsed = parseReminderRequest(content);
  if (parsed.isReminderRequest) {
    if (parsed.time) {
      await confirmSet(message, userId, parsed.time, parsed.customMessage);
    } else {
      setupStates.set(userId, { step: 'awaiting_time' });
      await message.reply(`Sure! I'd love to set up a daily reminder for you. 📝\n\n${ASK_TIME}`);
    }
    return true;
  }
  return false;
}

async function init(client) {
  clientRef = client;
  await load();
  cron.schedule('* * * * *', () => sendDue().catch((e) => console.error('[PersonalReminders] sendDue:', e.message)), { timezone: 'Asia/Kolkata' });
  console.log('[PersonalReminders] Checker started (every minute, IST)');
}

module.exports = {
  init, handleDM, load,
  getReminder: (userId) => reminders.get(userId) || null,
  _test: { parseTimeText, parseReminderRequest, reminders },
};
