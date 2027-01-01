// Personal daily DM reminders: !reminder guided setup + natural-language
// ("remind me at 9 PM") + pause/resume/change/stop. Persisted ONLY in
// daily_reminders (new-portal DB) - no local JSON fallback. If the DB
// is not configured/reachable, reminders live in memory for this process
// only and are lost on restart.
const cron = require('node-cron');
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
} = require('discord.js');
const db = require('../db');
const { istHHMM, istDateString } = require('../lib/time');
const DEFAULT_MESSAGE =
  '⏰ **Daily Progress Reminder!**\n\n' +
  'Time to post your daily progress! 📝\n\n' +
  'Head to the server and share what you learned today.\n\n' +
  'Keep the momentum going! 🚀';

const reminders = new Map(); // userId -> {time:'HH:MM', customMessage, active}
const setupStates = new Map(); // userId -> {step:'awaiting_time'|'awaiting_message', time?}
const timeDrafts = new Map(); // userId -> {hour:'9', minute:'00', ampm:'PM'}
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
  const c = db.getClient();
  if (!c) {
    console.warn('[PersonalReminders] DB not configured - reminders are in-memory ONLY (lost on restart)');
    return;
  }
  try {
    const { data, error } = await c.from('daily_reminders').select('user_id,time,custom_message,is_active');
    if (error) throw error;
    for (const row of data || []) {
      reminders.set(row.user_id, { userId: row.user_id, time: row.time, customMessage: row.custom_message || null, active: row.is_active !== false });
    }
  } catch (err) { console.warn('[PersonalReminders] DB load failed, starting empty:', err.message); }
  console.log(`[PersonalReminders] Loaded ${reminders.size} reminder(s)`);
}

async function save(userId) {
  const r = reminders.get(userId);
  const c = db.getClient();
  if (!c || !r) return;
  try {
    const { error } = await c.from('daily_reminders').upsert(
      { user_id: userId, time: r.time, custom_message: r.customMessage, is_active: r.active, updated_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    );
    if (error) throw error;
  } catch (err) { console.warn('[PersonalReminders] DB save failed (kept in memory only):', err.message); }
}

async function remove(userId) {
  reminders.delete(userId);
  const c = db.getClient();
  if (!c) return;
  try { await c.from('daily_reminders').delete().eq('user_id', userId); } catch { /* in-memory already removed */ }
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
const PANEL_TEXT = 'Set your daily progress reminder (IST). Use the buttons below — each option opens a form.';

function statusText(userId) {
  const r = reminders.get(userId);
  if (!r) return '⏰ **Daily Reminder**\nStatus: not set.\n\nClick **Set / Edit** to create one.';
  return (
    `⏰ **Daily Reminder**\n` +
    `• Time: **${display12hr(r.time)} IST** (${r.time})\n` +
    `• Message: ${r.customMessage ? `"${r.customMessage}"` : '(default progress reminder)'}\n` +
    `• Status: ${r.active ? '✅ Active' : '⏸️ Paused'}`
  );
}

function panelRows(userId) {
  const r = reminders.get(userId);
  const has = Boolean(r);
  const active = Boolean(r?.active);
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('pr:set').setLabel(has ? 'Set / Edit' : 'Set Reminder').setStyle(ButtonStyle.Primary).setEmoji('⏰'),
      new ButtonBuilder().setCustomId('pr:message').setLabel('Set Message').setStyle(ButtonStyle.Secondary).setEmoji('📝').setDisabled(!has),
      new ButtonBuilder().setCustomId('pr:toggle').setLabel(active ? 'Pause' : 'Resume').setStyle(active ? ButtonStyle.Secondary : ButtonStyle.Success).setEmoji(active ? '⏸️' : '▶️').setDisabled(!has),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('pr:test').setLabel('Test DM').setStyle(ButtonStyle.Secondary).setEmoji('📨').setDisabled(!has),
      new ButtonBuilder().setCustomId('pr:status').setLabel('Status').setStyle(ButtonStyle.Secondary).setEmoji('ℹ️'),
      new ButtonBuilder().setCustomId('pr:stop').setLabel('Stop').setStyle(ButtonStyle.Danger).setEmoji('🗑️').setDisabled(!has),
    ),
  ];
}

function panelPayload(userId, extra = '') {
  const body = `${statusText(userId)}\n\n${PANEL_TEXT}${extra ? `\n\n${extra}` : ''}`;
  return { content: body, components: panelRows(userId) };
}

async function confirmSet(userId, time, customMessage) {
  const existing = reminders.get(userId) || {};
  reminders.set(userId, { userId, time, customMessage: customMessage ?? existing.customMessage ?? null, active: true });
  await save(userId);
}

function toDraft(hhmm) {
  const [h, m] = (hhmm || '21:00').split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hour = h === 0 ? 12 : h > 12 ? h - 12 : h;
  const minute = String(m).padStart(2, '0');
  // snap to nearest 5
  const snapped = String(Math.round(Number(minute) / 5) * 5 % 60).padStart(2, '0');
  return { hour: String(hour), minute: snapped, ampm };
}

function draftToHHMM(d) {
  let h = Number(d.hour);
  const m = Number(d.minute);
  if (d.ampm === 'PM' && h !== 12) h += 12;
  if (d.ampm === 'AM' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function getDraft(userId) {
  if (!timeDrafts.has(userId)) {
    const r = reminders.get(userId);
    timeDrafts.set(userId, toDraft(r?.time || '21:00'));
  }
  return timeDrafts.get(userId);
}

function timePickerPayload(userId, note = '') {
  const d = getDraft(userId);
  const hours = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const minutes = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));
  const hourRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('pr:hour').setPlaceholder('Hour').addOptions(
      hours.map((h) => new StringSelectMenuOptionBuilder().setLabel(h).setValue(h).setDefault(d.hour === h)),
    ),
  );
  const minuteRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('pr:minute').setPlaceholder('Minute').addOptions(
      minutes.map((m) => new StringSelectMenuOptionBuilder().setLabel(`:${m}`).setValue(m).setDefault(d.minute === m)),
    ),
  );
  const ampmRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('pr:ampm').setPlaceholder('AM / PM').addOptions(
      ['AM', 'PM'].map((p) => new StringSelectMenuOptionBuilder().setLabel(p).setValue(p).setDefault(d.ampm === p)),
    ),
  );
  const actionRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('pr:saveTime').setLabel('Save Time').setStyle(ButtonStyle.Success).setEmoji('✅'),
    new ButtonBuilder().setCustomId('pr:cancelTime').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  const hhmm = draftToHHMM(d);
  const content = `⏰ **Select reminder time (IST)**\nSelected: **${display12hr(hhmm)} IST** (${hhmm})\n\nPick hour, minute, and AM/PM, then click **Save Time**.${note ? `\n\n${note}` : ''}`;
  return { content, components: [hourRow, minuteRow, ampmRow, actionRow] };
}

function buildMessageModal(userId) {
  const r = reminders.get(userId);
  const modal = new ModalBuilder().setCustomId('pr:modal:message').setTitle('Set Reminder Message');
  const msgInput = new TextInputBuilder()
    .setCustomId('message')
    .setLabel('Custom message (leave empty for default)')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Time to post your daily progress!')
    .setRequired(false)
    .setMaxLength(500);
  if (r?.customMessage) msgInput.setValue(r.customMessage);
  modal.addComponents(new ActionRowBuilder().addComponents(msgInput));
  return modal;
}

function buildStopModal() {
  const modal = new ModalBuilder().setCustomId('pr:modal:stop').setTitle('Stop Daily Reminder');
  const input = new TextInputBuilder()
    .setCustomId('confirm')
    .setLabel('Type STOP to confirm')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('STOP')
    .setRequired(true)
    .setMaxLength(10);
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}

async function handleInteraction(interaction) {
  const id = interaction.customId || '';
  if (!id.startsWith('pr:')) return false;
  const userId = interaction.user.id;

  if (interaction.isStringSelectMenu()) {
    const d = getDraft(userId);
    if (id === 'pr:hour') { d.hour = interaction.values[0]; await interaction.update(timePickerPayload(userId)); return true; }
    if (id === 'pr:minute') { d.minute = interaction.values[0]; await interaction.update(timePickerPayload(userId)); return true; }
    if (id === 'pr:ampm') { d.ampm = interaction.values[0]; await interaction.update(timePickerPayload(userId)); return true; }
    return false;
  }

  if (interaction.isButton()) {
    if (id === 'pr:set') {
      timeDrafts.delete(userId);
      await interaction.reply({ ...timePickerPayload(userId), ephemeral: true });
      return true;
    }
    if (id === 'pr:saveTime') {
      const d = getDraft(userId);
      const time = draftToHHMM(d);
      await confirmSet(userId, time, null);
      timeDrafts.delete(userId);
      await interaction.update({ content: `✅ Reminder saved for **${display12hr(time)} IST** (${time}).\n\nUse \`!reminder\` to manage it.`, components: [] });
      return true;
    }
    if (id === 'pr:cancelTime') {
      timeDrafts.delete(userId);
      await interaction.update({ content: 'Cancelled.', components: [] });
      return true;
    }
    if (id === 'pr:message') {
      if (!reminders.has(userId)) { await interaction.reply({ content: 'No reminder set yet. Click **Set Reminder** first.', ephemeral: true }); return true; }
      await interaction.showModal(buildMessageModal(userId)); return true;
    }
    if (id === 'pr:toggle') {
      const r = reminders.get(userId);
      if (!r) { await interaction.reply({ content: 'No reminder to pause/resume. Set one first.', ephemeral: true }); return true; }
      r.active = !r.active;
      await save(userId);
      await interaction.update(panelPayload(userId, r.active ? '▶️ Reminder resumed.' : '⏸️ Reminder paused.'));
      return true;
    }
    if (id === 'pr:test') {
      const r = reminders.get(userId);
      if (!r) { await interaction.reply({ content: 'No reminder set yet.', ephemeral: true }); return true; }
      try {
        await interaction.user.send(r.customMessage || DEFAULT_MESSAGE);
        await interaction.reply({ content: '📨 Test DM sent.', ephemeral: true });
      } catch (err) {
        await interaction.reply({ content: `Could not DM you: ${err.message}. Check your DM privacy settings.`, ephemeral: true });
      }
      return true;
    }
    if (id === 'pr:status') {
      await interaction.update(panelPayload(userId));
      return true;
    }
    if (id === 'pr:stop') {
      if (!reminders.has(userId)) { await interaction.reply({ content: 'No reminder to stop.', ephemeral: true }); return true; }
      await interaction.showModal(buildStopModal());
      return true;
    }
    return false;
  }

  if (interaction.isModalSubmit()) {
    if (id === 'pr:modal:message') {
      const r = reminders.get(userId);
      if (!r) { await interaction.reply({ content: 'No reminder set yet. Use **Set Reminder** first.', ephemeral: true }); return true; }
      const msgRaw = (interaction.fields.getTextInputValue('message') || '').trim();
      r.customMessage = msgRaw || null;
      await save(userId);
      await interaction.reply({ content: msgRaw ? `✅ Custom message saved.\n\n📝 ${msgRaw}` : '✅ Custom message cleared (default will be used).', ephemeral: true });
      return true;
    }
    if (id === 'pr:modal:stop') {
      const confirm = (interaction.fields.getTextInputValue('confirm') || '').trim().toUpperCase();
      if (confirm !== 'STOP') {
        await interaction.reply({ content: 'Cancelled — type STOP exactly to remove the reminder.', ephemeral: true });
        return true;
      }
      await remove(userId);
      await interaction.reply({ content: '🗑️ Daily reminder removed. Use `!reminder` to create a new one.', ephemeral: true });
      return true;
    }
    return false;
  }

  return false;
}

async function handleDM(message) {
  const userId = message.author.id;
  const content = (message.content || '').trim();
  const lower = content.toLowerCase();

  // Legacy in-progress text setup (kept safe): cancel it and show panel.
  if (setupStates.has(userId) && (lower === 'cancel' || lower === 'stop' || lower === 'exit')) {
    setupStates.delete(userId);
    await message.reply('Reminder setup cancelled.');
    return true;
  }
  if (setupStates.has(userId)) { setupStates.delete(userId); }

  if (lower === '!reminder' || lower === '!status' || lower === '!remind') {
    await message.reply(panelPayload(userId));
    return true;
  }
  if (lower === '!pause' || lower === '!resume') {
    const r = reminders.get(userId);
    if (!r) { await message.reply(panelPayload(userId, 'No reminder set yet.')); return true; }
    r.active = lower === '!resume';
    await save(userId);
    await message.reply(panelPayload(userId, r.active ? '▶️ Reminder resumed.' : '⏸️ Reminder paused.'));
    return true;
  }
  if (lower === '!change time' || lower === '!change message') {
    await message.reply(panelPayload(userId, 'Use the buttons below to update your reminder.'));
    return true;
  }
  if (lower === '!stop') {
    if (!reminders.has(userId)) { await message.reply(panelPayload(userId, 'No reminder to remove.')); return true; }
    await remove(userId);
    await message.reply(panelPayload(userId, '🗑️ Daily reminder removed.'));
    return true;
  }

  // Natural-language quick set (no multi-step): "remind me at 9 pm"
  const parsed = parseReminderRequest(content);
  if (parsed.isReminderRequest) {
    if (parsed.time) {
      await confirmSet(userId, parsed.time, parsed.customMessage);
      await message.reply(panelPayload(userId, `✅ Saved for **${display12hr(parsed.time)} IST**.`));
    } else {
      await message.reply(panelPayload(userId, 'Tell me a time, e.g. `remind me at 9 PM`, or click **Set / Edit**.'));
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
  init, handleDM, handleInteraction, load,
  getReminder: (userId) => reminders.get(userId) || null,
  _test: { parseTimeText, parseReminderRequest, reminders },
};
