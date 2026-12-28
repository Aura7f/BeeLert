// Meeting scheduling: panel + modal, chat wizard, attendance lifecycle.
// State is IN-MEMORY ONLY; Discord events are the restart source of truth.
'use strict';
const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder,
  TextInputStyle, MessageFlags, GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus, StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
} = require('discord.js');
const config = require('../config');
const db = require('../db');
const { istParts, istDateString, addDays } = require('../lib/time');
const BOT_TAG = 'BeeLert meeting', IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // UTC = IST wall - 5:30
const WIZARD_TIMEOUT = 2 * 60 * 1000, MIN_LOUNGE_MS = 10 * 60 * 1000, PRE_START_TRACK_MS = 15 * 60 * 1000;
const { Scheduled, Active, Completed, Canceled } = GuildScheduledEventStatus;
const EPH = MessageFlags ? MessageFlags.Ephemeral : undefined;
const VOICE_CHANNELS = config.meetingVoiceChannels || [];

// Multi-server schedule channels: SCHEDULE_MEET_CHANNEL_ID may hold several
// comma-separated channel ids (one per server). Panel + wizard run in each.
const SCHEDULE_CHANNEL_IDS = new Set(
  ((config.scheduleMeetChannelIds && config.scheduleMeetChannelIds.length
    ? config.scheduleMeetChannelIds : [config.scheduleMeetChannelId]) || []).map(String).filter(Boolean),
);
const isScheduleChannel = (id) => !!id && SCHEDULE_CHANNEL_IDS.has(String(id));
// Per-guild voice channel lists: the schedule channel the user is in decides
// the server. If that guild's own channel list contains any configured VC id,
// it IS the configured (home) guild -> use the configured list as-is.
// Otherwise use THAT guild's voice channels dynamically. A guild whose
// channels can't be listed yet (empty cache at startup, fetch failed) falls
// back to the configured list for that call only and is NOT cached, so the
// next panel/wizard retries instead of pinning the wrong server's list.
const guildVcCache = new Map(); // guildId -> successfully resolved list only
async function voiceChannelsForGuild(guild) {
  if (!guild?.id || !VOICE_CHANNELS.length) return VOICE_CHANNELS;
  if (guildVcCache.has(guild.id)) return guildVcCache.get(guild.id);
  let result = null;
  try {
    let chans = collectionValues(guild.channels?.cache);
    if (!chans.length && typeof guild.channels?.fetch === 'function') {
      try { chans = collectionValues(await guild.channels.fetch()); } catch { /* retry next call */ }
    }
    const ids = new Set(chans.map((c) => String(c?.id || '')));
    if (VOICE_CHANNELS.some((vc) => ids.has(String(vc.id)))) {
      result = VOICE_CHANNELS; // this guild owns the configured VCs
    } else if (chans.length) {
      const vcs = chans
        .filter((c) => c && (c.type === 2 || c.type === 'GUILD_VOICE'))
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((c) => ({ id: String(c.id), name: c.name || 'Voice' }));
      if (vcs.length) result = vcs; // this guild's own voice channels
    }
  } catch { result = null; }
  if (!result) {
    logErr(`voiceChannelsForGuild: channels not listable yet for guild ${guild.id}, using configured list this once (retrying next time)`);
    return VOICE_CHANNELS;
  }
  guildVcCache.set(guild.id, result);
  log(`VC list for guild ${guild.id}: ${result === VOICE_CHANNELS ? 'configured' : `${result.length} dynamic`} channel(s)`);
  return result;
}
let client = null, cronRegistered = false, ticking = false, localSeq = 0;
const meetings = new Map(); // id -> meeting record (see registerMeeting)
const wizards = new Map(); // userId -> wizard session
let lounge = null; // {startedAt, channelName, participants:Map} | null
const log = (...a) => console.log('[Meetings]', ...a), logErr = (...a) => console.error('[Meetings]', ...a);

function getDb() { try { return db.isConfigured() ? db.getClient() : null; } catch { return null; } }
const toIso = (ms) => (ms ? new Date(ms).toISOString() : null);
function toSeconds(ms) { if (ms == null) return null; return Math.max(0, Math.floor(ms / 1000)); }

async function dbUpsertMeeting(m) {
  const c = getDb(); if (!c) return null;
  const row = {
    title: m.title,
    guild_id: m.guildId || null,
    voice_channel_id: m.channelId,
    voice_channel_name: m.channelName || '',
    creator_discord_user_id: m.creatorId || null,
    discord_event_id: m.discordEventId || null,
    confirmation_message_id: m.confirmationMessageId || null,
    confirmation_channel_id: m.confirmationChannelId || null,
    schedule_channel_id: m.scheduleChannelId || null,
    scheduled_start_at: toIso(m.startAt),
    scheduled_end_at: toIso(m.endAt),
    started_at: toIso(m.startedAt),
    ended_at: toIso(m.endedAt),
    cancelled_at: toIso(m.cancelledAt),
    status: m.status || (m.endedHandled ? 'completed' : (m.started ? 'active' : 'scheduled')),
  };
  try {
    if (m.dbId) {
      const { error } = await c.from('meetings').update(row).eq('id', m.dbId);
      if (error) throw error;
      return m.dbId;
    }
    if (m.discordEventId) {
      const { data, error } = await c.from('meetings').upsert(row, { onConflict: 'discord_event_id' }).select('id').single();
      if (error) throw error;
      m.dbId = data?.id || m.dbId || null;
      return m.dbId;
    }
    const { data, error } = await c.from('meetings').insert(row).select('id').single();
    if (error) throw error;
    m.dbId = data?.id || null;
    return m.dbId;
  } catch (e) { logErr('DB upsert meeting failed:', e.message); return null; }
}

async function dbUpdateMeeting(m, patch) {
  const c = getDb(); if (!c || !m?.dbId) return;
  try { const { error } = await c.from('meetings').update(patch).eq('id', m.dbId); if (error) throw error; }
  catch (e) { logErr('DB update meeting failed:', e.message); }
}

async function dbEnsureMeeting(m) {
  if (m.dbId) return m.dbId;
  return dbUpsertMeeting(m);
}

async function dbCloseOpenSessions(m, now) {
  const c = getDb(); if (!c || !m?.dbId) return;
  try {
    const { data, error } = await c.from('meeting_attendance_sessions')
      .select('id,joined_at').eq('meeting_id', m.dbId).is('left_at', null);
    if (error) throw error;
    for (const row of (data || [])) {
      const leftAt = toIso(now);
      const joinedMs = row.joined_at ? new Date(row.joined_at).getTime() : now;
      const dur = toSeconds(now - joinedMs);
      const { error: uErr } = await c.from('meeting_attendance_sessions').update({ left_at: leftAt, duration_seconds: dur }).eq('id', row.id);
      if (uErr) throw uErr;
    }
  } catch (e) { logErr('DB close open sessions failed:', e.message); }
}

async function dbRecordJoin(m, userId, name, now) {
  await dbEnsureMeeting(m);
  const c = getDb(); if (!c || !m?.dbId) return;
  try {
    const { data, error } = await c.from('meeting_attendance_sessions')
      .select('id').eq('meeting_id', m.dbId).eq('discord_user_id', String(userId)).is('left_at', null).limit(1);
    if (error) throw error;
    if (data && data.length) return;
    const { error: insErr } = await c.from('meeting_attendance_sessions').insert({
      meeting_id: m.dbId, discord_user_id: String(userId), username: String(name || ''), display_name: String(name || ''),
      joined_at: toIso(now),
    });
    if (insErr) throw insErr;
  } catch (e) { logErr('DB record join failed:', e.message); }
}

async function dbRecordLeave(m, userId, now) {
  const c = getDb(); if (!c || !m?.dbId) return;
  try {
    const { data, error } = await c.from('meeting_attendance_sessions')
      .select('id,joined_at').eq('meeting_id', m.dbId).eq('discord_user_id', String(userId)).is('left_at', null)
      .order('joined_at', { ascending: false }).limit(1);
    if (error) throw error;
    const row = (data || [])[0];
    if (!row) return;
    const joinedMs = row.joined_at ? new Date(row.joined_at).getTime() : now;
    const { error: uErr } = await c.from('meeting_attendance_sessions').update({ left_at: toIso(now), duration_seconds: toSeconds(now - joinedMs) }).eq('id', row.id);
    if (uErr) throw uErr;
  } catch (e) { logErr('DB record leave failed:', e.message); }
}
const unref = (t) => { if (t?.unref) t.unref(); return t; };
async function fetchChannel(id) {
  if (!id || !client) return null;
  try { if (client.channels?.fetch) return await client.channels.fetch(id); } catch { /* next */ }
  try { return client.channels?.cache?.get?.(id) || null; } catch { return null; }
}
async function fetchGuild(id) {
  if (!id || !client) return null;
  try { return client.guilds?.cache?.get?.(id) || null; } catch { return null; }
}
function collectionValues(coll) {
  if (!coll) return [];
  if (Array.isArray(coll)) return [...coll];
  if (typeof coll.values === 'function') { try { return [...coll.values()]; } catch { return []; } }
  if (typeof coll[Symbol.iterator] === 'function') { try { return [...coll]; } catch { return []; } }
  return Object.values(coll);
}
const listGuilds = () => (Array.isArray(client?.guilds) ? client.guilds : collectionValues(client?.guilds?.cache));
function humanMembers(channel) {
  const out = [];
  for (const m of collectionValues(channel?.members)) {
    const user = m?.user || m;
    if (!user || user.bot) continue;
    const id = m.id || user.id;
    if (id) out.push({ id, name: user.username || user.globalName || m.displayName || m.username || 'Unknown' });
  }
  return out;
}
async function channelHumanCount(channelId) {
  const ch = await fetchChannel(channelId);
  return !ch?.members ? null : humanMembers(ch).length; // null = unknown, skip tick
}
async function sendText(channelOrId, text) {
  try {
    const ch = channelOrId?.send ? channelOrId : await fetchChannel(channelOrId);
    if (!ch?.send) { logErr('channel unavailable:', channelOrId?.id || channelOrId); return null; }
    return await ch.send(text);
  } catch (e) { logErr('send failed:', e.message); return null; }
}
async function safeReply(i, p) { try { return i?.reply ? await i.reply(p) : null; } catch (e) { logErr('reply failed:', e.message); return null; } }
async function safeUpdate(i, p) {
  try { if (i?.update) return await i.update(p); } catch (e) { logErr('update failed:', e.message); }
  return safeReply(i, p);
}
const istWallToUtcMs = (d, t) => Date.UTC(d.year, d.month - 1, d.day, t.hour, t.minute) - IST_OFFSET_MS;
function parseDMY(input) {
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(String(input || '').trim());
  if (!m) return null;
  const day = Number(m[1]), month = Number(m[2]);
  let year = m[3] ? Number(m[3]) : Number(istParts().year);
  if (m[3]?.length === 2) year += 2000;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const c = new Date(Date.UTC(year, month - 1, day)); // reject e.g. 31/02
  return c.getUTCFullYear() === year && c.getUTCMonth() === month - 1 && c.getUTCDate() === day ? { day, month, year } : null;
}
function parseDateInput(input) {
  const t = String(input || '').trim().toLowerCase();
  if (t === 'today') { const p = istParts(); return { day: Number(p.day), month: Number(p.month), year: Number(p.year) }; }
  if (t === 'tomorrow') { const [y, mo, d] = addDays(istDateString(), 1).split('-').map(Number); return { day: d, month: mo, year: y }; }
  return parseDMY(t);
}
function parseTimeOfDay(input) { // "8:00 PM" | "8 PM" | "20:00" | "8"
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*([aApP][mM])?\s*(?:ist)?\s*$/i.exec(String(input || ''));
  if (!m) return null;
  let hour = Number(m[1]); const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (minute > 59) return null;
  const period = m[3]?.toUpperCase();
  if (period) {
    if (hour < 1 || hour > 12) return null;
    if (period === 'PM' && hour !== 12) hour += 12;
    if (period === 'AM' && hour === 12) hour = 0;
  } else if (hour > 23) return null;
  return { hour, minute };
}
function resolveVoiceChannel(input, channels) {
  const list = channels && channels.length ? channels : VOICE_CHANNELS;
  if (input == null) return null;
  const raw = String(input).trim();
  if (/^\d+$/.test(raw)) { const n = Number(raw); return n >= 1 && n <= list.length ? list[n - 1] : null; }
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = norm(raw);
  return want ? (list.find((c) => norm(c.name) === want)
    || list.find((c) => norm(c.name).includes(want) || want.includes(norm(c.name))) || null) : null;
}
const fmtTime = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(ms));

function toDraftTime(t) {
  const base = t || { hour: 20, minute: 0 };
  const h24 = Number(base.hour);
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const hour = h24 === 0 ? 12 : h24 > 12 ? h24 - 12 : h24;
  const minute = String(Math.round(Number(base.minute) / 5) * 5 % 60).padStart(2, '0');
  return { hour: String(hour), minute, ampm };
}
function draftToTime(d) {
  let h = Number(d.hour);
  const minute = Number(d.minute);
  if (d.ampm === 'PM' && h !== 12) h += 12;
  if (d.ampm === 'AM' && h === 12) h = 0;
  return { hour: h, minute };
}
function getTimeDraft(session, which) {
  const key = which === 'end' ? 'endDraft' : 'startDraft';
  if (!session[key]) {
    const seed = which === 'end' ? (session.end || { hour: 22, minute: 0 }) : (session.start || { hour: 20, minute: 0 });
    session[key] = toDraftTime(seed);
  }
  return session[key];
}
function timePickerComponents(session, which) {
  const d = getTimeDraft(session, which);
  const hours = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const minutes = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));
  const prefix = which === 'end' ? 'mwe' : 'mws';
  const hourRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(`mw:${prefix}:hour`).setPlaceholder('Hour').addOptions(
      hours.map((h) => new StringSelectMenuOptionBuilder().setLabel(h).setValue(h).setDefault(d.hour === h)),
    ),
  );
  const minuteRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(`mw:${prefix}:minute`).setPlaceholder('Minute').addOptions(
      minutes.map((m) => new StringSelectMenuOptionBuilder().setLabel(`:${m}`).setValue(m).setDefault(d.minute === m)),
    ),
  );
  const ampmRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(`mw:${prefix}:ampm`).setPlaceholder('AM / PM').addOptions(
      ['AM', 'PM'].map((p) => new StringSelectMenuOptionBuilder().setLabel(p).setValue(p).setDefault(d.ampm === p)),
    ),
  );
  const actionRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`mw:${prefix}:save`).setLabel('Save Time').setStyle(ButtonStyle.Success).setEmoji('✅'),
    new ButtonBuilder().setCustomId(`mw:${prefix}:cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  return [hourRow, minuteRow, ampmRow, actionRow];
}
function timePickerText(session, which) {
  const d = getTimeDraft(session, which);
  const t = draftToTime(d);
  const label = which === 'end' ? 'END' : 'START';
  const ft = (x) => `${x.hour % 12 || 12}:${String(x.minute).padStart(2, '0')} ${x.hour >= 12 ? 'PM' : 'AM'}`;
  const date = session.date ? `${session.date.day}/${session.date.month}/${session.date.year}` : '';
  const extra = which === 'end' && session.start ? `\nStart: **${ft(session.start)} IST**` : '';
  return `📅 **Meeting Scheduler** - Step ${which === 'end' ? 4 : 3}/5\n\nTopic: **${session.title}**\nDate: **${date}**${extra}\n\n⏰ Select **${label} time (IST)**: **${ft(t)}**\n\nPick hour, minute, AM/PM then click **Save Time**. (You can also type like \`8:30 PM\`)`;
}

function channelPickerPayload(session) {
  const ft = (t) => (t ? `${t.hour % 12 || 12}:${String(t.minute).padStart(2, '0')} ${t.hour >= 12 ? 'PM' : 'AM'}` : '');
  const d = session.date ? `${session.date.day}/${session.date.month}/${session.date.year}` : '';
  const vcs = (session.vcList || VOICE_CHANNELS).slice(0, 25);
  const options = vcs.map((c, i) => new StringSelectMenuOptionBuilder().setLabel(String(c.name).slice(0, 100)).setValue(String(c.id)).setDescription(`Option ${i + 1}`.slice(0, 100)));
  const rows = [];
  if (options.length) {
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId('mw:ch:pick').setPlaceholder('Select a voice channel').addOptions(options),
    ));
  }
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mw:ch:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  ));
  const content = `📅 **Meeting Scheduler** - Step 5/5\n\nTopic: **${session.title}**\nDate: **${d}**\nTime: **${ft(session.start)} - ${ft(session.end)} IST**\n\n📍 **Select a voice channel:**${options.length ? '' : '\nNo voice channels configured.'}\n\n(You can also type the number or channel name.)`;
  return { content, components: rows };
}
const fmtDateTime = (ms) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(ms));
const durStr = (ms) => { const mins = Math.floor(Math.max(0, ms) / 60000), h = Math.floor(mins / 60); return h ? `${h}h ${mins % 60}m` : `${mins}m`; };
const hmStr = (ms) => `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
function ensureAttendee(map, userId, name) {
  let a = map.get(userId);
  if (!a) { a = { name: name || 'Unknown', totalMs: 0, sessions: [] }; map.set(userId, a); }
  else if (name && name !== 'Unknown') a.name = name;
  return a;
}
function openSession(map, userId, name, now) {
  const a = ensureAttendee(map, userId, name);
  if (!a.sessions.some((s) => s.leave === null)) a.sessions.push({ join: now, leave: null });
}
function closeSession(map, userId, now) {
  const a = map.get(userId), open = a?.sessions.find((s) => s.leave === null);
  if (open) { open.leave = now; a.totalMs += Math.max(0, now - open.join); }
}
function attendanceRows(map, from, to) { // per-user ms clipped to [from,to]
  const rows = [];
  for (const [userId, a] of map.entries()) {
    let ms = 0;
    for (const s of a.sessions) { const st = Math.max(s.join, from), en = Math.min(s.leave ?? to, to); if (en > st) ms += en - st; }
    if (ms > 0) rows.push({ userId, name: a.name, ms });
  }
  return rows.sort((x, y) => y.ms - x.ms);
}

function registerMeeting(o) {
  const m = {
    id: o.discordEventId || `local_${Date.now()}_${++localSeq}`, title: o.title,
    channelId: o.channelId, channelName: o.channelName, startAt: o.startAt, endAt: o.endAt,
    creatorId: o.creatorId || null, started: !!o.started, endedHandled: false, extended: false,
    xNotified: false, discordEventId: o.discordEventId || null,
    confirmationMessageId: o.confirmationMessageId || null,
    confirmationChannelId: o.confirmationChannelId || null,
    scheduleChannelId: o.scheduleChannelId || null,
    guildId: o.guildId || null, attendees: new Map(),
    dbId: o.dbId || null, status: o.status || 'scheduled',
    startedAt: o.startedAt || null, endedAt: o.endedAt || null, cancelledAt: o.cancelledAt || null,
  };
  meetings.set(m.id, m);
  return m;
}
async function createDiscordEvent(guild, m) {
  if (!guild?.scheduledEvents?.create) return null;
  try {
    const ev = await guild.scheduledEvents.create({
      name: m.title, scheduledStartTime: new Date(m.startAt), scheduledEndTime: new Date(m.endAt),
      privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
      entityType: GuildScheduledEventEntityType.Voice, channel: m.channelId, channelId: m.channelId,
      description: `${BOT_TAG} — scheduled by <@${m.creatorId}>. Automated attendance tracking.`,
    });
    return ev?.id || null;
  } catch (e) { logErr('createDiscordEvent failed:', e.message); return null; }
}
const confirmationText = (m, heading = '✅ **Meeting Scheduled**') =>
  `${heading}\n👤 By: <@${m.creatorId}>\n📅 ${fmtDateTime(m.startAt)}\n` +
  `🕐 ${fmtTime(m.startAt)} - ${fmtTime(m.endAt)} IST (${durStr(m.endAt - m.startAt)})\n` +
  `📝 **${m.title}**\n📍 ${m.channelName} (<#${m.channelId}>)\n\n⏰ Attendance tracking will start automatically at meeting time.`;
async function scheduleMeeting({ guild, title, vc, startAt, endAt, creatorId, scheduleChannel }) {
  const confCh = scheduleChannel || config.scheduleMeetChannelId;
  const confChId = confCh?.id || confCh || null;
  const base = { title, channelId: vc.id, channelName: vc.name, startAt, endAt, creatorId, guildId: guild?.id || null, scheduleChannelId: confChId };
  const m = registerMeeting({ ...base, discordEventId: guild ? await createDiscordEvent(guild, base) : null });
  await dbUpsertMeeting(m);
  const confMsg = await sendText(confCh, confirmationText(m));
  if (confMsg?.id) {
    m.confirmationMessageId = confMsg.id;
    m.confirmationChannelId = confChId;
    await dbUpdateMeeting(m, { confirmation_message_id: confMsg.id, confirmation_channel_id: confChId });
  }
  await sendText(config.meetingSummaryChannelId, confirmationText(m, '📋 **Meeting Details**'));
  log(`scheduled "${title}" in ${vc.name} at ${fmtDateTime(startAt)} (event=${m.discordEventId || 'local-only'})`);
  return m;
}
async function getGuildEvent(guild, eventId) {
  if (!guild?.scheduledEvents?.fetch || !eventId) return null;
  try { return await guild.scheduledEvents.fetch(eventId); } catch (e) { logErr('fetch event failed:', e.message); return null; }
}
async function trySetEventStatus(ev, status) {
  if (!ev) return;
  if (typeof ev.setStatus === 'function') await ev.setStatus(status);
  else if (typeof ev.edit === 'function') await ev.edit({ status });
}
async function meetingGuildEvent(m) {
  const guild = (await fetchGuild(m.guildId)) || listGuilds()[0];
  return getGuildEvent(guild, m.discordEventId);
}
async function deleteConfirmationMessage(m) {
  if (!m.confirmationMessageId) return;
  const id = m.confirmationMessageId; m.confirmationMessageId = null;
  try {
    const ch = await fetchChannel(m.confirmationChannelId || config.scheduleMeetChannelId);
    let msg = null;
    if (ch?.messages?.fetch) { try { msg = await ch.messages.fetch(id); } catch { msg = null; } }
    if (msg?.delete) await msg.delete();
  } catch (e) { logErr('delete confirmation failed:', e.message); }
}
async function cleanupMeeting(m) { // complete + delete Discord event, delete confirmation, remove
  meetings.delete(m.id);
  if (m.discordEventId) {
    try {
      const ev = await meetingGuildEvent(m);
      if (ev) {
        try { await trySetEventStatus(ev, Completed); } catch (e) { logErr('complete event failed:', e.message); }
        if (ev.delete) await ev.delete();
      }
    } catch (e) { logErr('delete discord event failed:', e.message); }
  }
  await deleteConfirmationMessage(m);
}
async function deleteMeetingAndEvent(m) { // user-cancelled: delete event, remove (cron then ignores it)
  m.status = 'cancelled'; m.cancelledAt = Date.now();
  await dbEnsureMeeting(m);
  await dbCloseOpenSessions(m, Date.now());
  await dbUpdateMeeting(m, { status: 'cancelled', cancelled_at: toIso(m.cancelledAt) });
  if (m.discordEventId) {
    try { const ev = await meetingGuildEvent(m); if (ev?.delete) await ev.delete(); }
    catch (e) { logErr('cancel: delete event failed:', e.message); }
  }
  meetings.delete(m.id);
  await deleteConfirmationMessage(m);
}

function attendanceText(m, final) {
  const now = Date.now();
  const from = m.startAt, to = final ? now : m.endAt;
  const rows = attendanceRows(m.attendees, from, to);
  const span = Math.max(1, to - from);
  let t = final
    ? `📊 **Final Meeting Report - Complete Attendance**\n\n📝 **${m.title}**\n🎙️ Channel: ${m.channelName}\n🕐 ${fmtTime(from)} - ${fmtTime(now)} IST (${durStr(span)})\n`
    : `📊 **Meeting Summary - Scheduled Period**\n\n📝 **${m.title}**\n🎙️ Channel: ${m.channelName}\n🕐 ${fmtTime(from)} - ${fmtTime(m.endAt)} IST (${durStr(span)})\n`;
  if (final && now > m.endAt) t += `⏱️ Overtime: ${Math.floor((now - m.endAt) / 60000)} minutes beyond scheduled end\n`;
  t += final ? '\n👥 **Complete Attendance:**\n\n' : '\n👥 **Attendance During Scheduled Time:**\n\n';
  if (!rows.length) return t + (final ? '❌ No participants.\n' : '❌ No participants attended.\n');
  for (const r of rows) {
    const pct = Math.round((r.ms / span) * 100);
    t += `• **${r.name}** - ${hmStr(r.ms)} (${pct}%)${pct >= 95 ? ' ⭐' : ''}\n`;
  }
  const avg = Math.floor(rows.reduce((s, r) => s + r.ms, 0) / rows.length / 60000);
  t += final
    ? `\n📈 **Statistics:**\n• Total participants: ${rows.length}\n• Average attendance: ${avg}m per member\n• Full attendance (95%+): ${rows.filter((r) => r.ms >= span * 0.95).length} members`
    : `\n📈 Average attendance: ${avg}m per member`;
  return t;
}
const postExtendedNotice = (m, count) => sendText(config.meetingSummaryChannelId,
  `⏱️ **Extended Beyond Scheduled Time**\n\n📝 ${m.title}\n🎙️ ${m.channelName}\n👥 ${count} member(s) still present\n\nContinuing to track until all participants leave...`);
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const m of [...meetings.values()]) {
      try {
        if (!m.started && now >= m.startAt) {
          m.started = true;
          m.status = 'active';
          m.startedAt = m.startedAt || now;
          await dbEnsureMeeting(m);
          await dbUpdateMeeting(m, { status: 'active', started_at: toIso(m.startedAt) });
          try { const ev = await meetingGuildEvent(m); await trySetEventStatus(ev, Active); }
          catch (e) { logErr('set ACTIVE failed:', e.message); }
          const ch = await fetchChannel(m.channelId);
          if (ch) {
            for (const u of humanMembers(ch)) {
              openSession(m.attendees, u.id, u.name, now);
              await dbRecordJoin(m, u.id, u.name, now);
            }
          }
          const ping = config.clanRoleId ? `\n\n<@&${config.clanRoleId}> The meeting is live, please join now!` : '';
          await sendText(config.generalChannelId, `🎬 **Meeting Started**\n\n📝 ${m.title}\n🎙️ <#${m.channelId}>${ping}`);
          log(`started "${m.title}"`);
        }
        if (m.started && !m.endedHandled && now >= m.endAt) {
          await sendText(config.meetingSummaryChannelId, attendanceText(m, false));
          m.endedHandled = true;
          const count = await channelHumanCount(m.channelId);
          if (count === 0) {
            m.status = 'completed'; m.endedAt = now;
            await dbEnsureMeeting(m);
            await dbCloseOpenSessions(m, now);
            await dbUpdateMeeting(m, { status: 'completed', ended_at: toIso(now) });
            await cleanupMeeting(m);
            continue;
          }
          m.extended = true; // >0 now, or unknown (null): extended branch resolves next tick
          m.status = 'extended';
          await dbUpdateMeeting(m, { status: 'extended' });
          if (count > 0) { await postExtendedNotice(m, count); m.xNotified = true; }
          continue;
        }
        if (m.extended && m.endedHandled) {
          const count = await channelHumanCount(m.channelId);
          if (count === null) continue;
          if (count > 0 && !m.xNotified) { await postExtendedNotice(m, count); m.xNotified = true; }
          else if (count === 0) {
            await sendText(config.meetingSummaryChannelId, attendanceText(m, true));
            m.status = 'completed'; m.endedAt = now;
            await dbEnsureMeeting(m);
            await dbCloseOpenSessions(m, now);
            await dbUpdateMeeting(m, { status: 'completed', ended_at: toIso(now) });
            await cleanupMeeting(m);
            log(`extended meeting finished "${m.title}"`);
          }
        }
      } catch (e) { logErr('tick meeting failed:', m.title, e.message); }
    }
  } catch (e) { logErr('tick failed:', e.message); } finally { ticking = false; }
}
function init(clientArg) {
  if (clientArg) client = clientArg;
  log('init: in-memory state only; Discord scheduled events are the restart source of truth (recovered in onReady)');
  if (cronRegistered) return;
  cronRegistered = true;
  try {
    require('node-cron').schedule('* * * * *', () => tick().catch((e) => logErr(e.message)), { timezone: 'Asia/Kolkata' });
  } catch {
    logErr('node-cron unavailable, falling back to setInterval');
    unref(setInterval(() => { tick().catch((e) => logErr(e.message)); }, 60000));
  }
}

function panelRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('schedule_meeting').setLabel('✏️ Use Form').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('start_wizard').setLabel('💬 Step-by-Step').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('view_meetings').setLabel('📋 View Meetings').setStyle(ButtonStyle.Secondary));
}
async function postPanelForChannel(channelId) {
  const channel = await fetchChannel(channelId);
  if (!channel?.send) { logErr('panel: schedule channel unavailable', channelId); return; }
  const vcs = await voiceChannelsForGuild(channel.guild);
  const list = vcs.map((c, i) => `${i + 1}. ${c.name}`).join('\n');
  const payload = {
    embeds: [new EmbedBuilder().setTitle('📅 MEETING SCHEDULER').setColor(0x5865f2)
      .setDescription('**Two ways to schedule:**\n📝 **Use Form** — quick modal form\n💬 **Step-by-Step** — guided chat wizard (or just type in this channel)\n📋 **View Meetings** — upcoming / live meetings\n\n**Voice channels:**\n' + list)],
    components: [panelRow()],
  };
  try {
    const recent = channel.messages?.fetch ? collectionValues(await channel.messages.fetch({ limit: 10 })) : [];
    const botId = client?.user?.id;
    const existing = recent.find((msg) => (!botId || msg.author?.id === botId) && (
      String(msg.content || '').includes('MEETING SCHEDULER')
      || (msg.embeds || []).some((e) => String(e.title || e.data?.title || '').includes('MEETING SCHEDULER'))));
    if (existing?.edit) { await existing.edit(payload); log('panel refreshed'); return; }
    if (existing) { log('panel already present, skipping'); return; }
  } catch (e) { logErr('panel refresh check failed, posting fresh:', e.message); }
  await channel.send(payload);
  log('panel posted in', channelId);
}
// Panel in EVERY configured schedule channel (multi-server: one per guild).
async function postPanel() {
  for (const id of SCHEDULE_CHANNEL_IDS) {
    try { await postPanelForChannel(id); } catch (e) { logErr('panel posting failed for', id, ':', e.message); }
  }
}
const eventMs = (v) => (v == null ? null : typeof v === 'number' ? v : v instanceof Date || typeof v?.getTime === 'function'
  ? v.getTime() : (Number.isNaN(Date.parse(String(v))) ? null : Date.parse(String(v))));
const normalizeStatus = (s) => (typeof s === 'number' ? s
  : ({ SCHEDULED: Scheduled, ACTIVE: Active, COMPLETED: Completed, CANCELED: Canceled, CANCELLED: Canceled }[String(s || '').toUpperCase()] ?? null));
const isBotCreatedEvent = (ev) => (!!client?.user?.id && ev.creatorId === client.user.id)
  || String(ev.description || '').includes(BOT_TAG);
async function recoverGuildEvents(guild) {
  if (!guild?.scheduledEvents?.fetch) return;
  for (const ev of collectionValues(await guild.scheduledEvents.fetch())) {
    try {
      if (!isBotCreatedEvent(ev)) continue;
      const now = Date.now(), startAt = eventMs(ev.scheduledStartTime), endAt = eventMs(ev.scheduledEndTime);
      const status = normalizeStatus(ev.status);
      if (status === Completed || status === Canceled) { if (ev.delete) await ev.delete(); continue; }
      if (endAt !== null && endAt <= now) { // past-ended / stale-active / past-end scheduled
        if (status === Active) { try { await trySetEventStatus(ev, Completed); } catch { /* delete anyway */ } }
        if (ev.delete) await ev.delete();
        continue;
      }
      const voiceish = ev.entityType === GuildScheduledEventEntityType.Voice || ev.entityType == null;
      if (!voiceish || startAt === null || endAt === null || meetings.has(ev.id)) continue;
      const ch = ev.channelId ? await fetchChannel(ev.channelId) : null;
      const vc = VOICE_CHANNELS.find((c) => c.id === ev.channelId);
      const creator = /<@([\w-]+)>/.exec(String(ev.description || ''));
      const m = registerMeeting({
        title: ev.name || 'Untitled meeting', channelId: ev.channelId,
        channelName: ch?.name || vc?.name || 'Unknown', startAt, endAt,
        creatorId: creator ? creator[1] : null, guildId: guild.id, discordEventId: ev.id,
        started: startAt <= now && endAt > now, status: (startAt <= now && endAt > now) ? 'active' : 'scheduled',
        startedAt: (startAt <= now && endAt > now) ? now : null,
      });
      await dbUpsertMeeting(m);
      if (m.started) {
        for (const u of humanMembers(ch)) { openSession(m.attendees, u.id, u.name, now); await dbRecordJoin(m, u.id, u.name, now); }
        try { await trySetEventStatus(ev, Active); } catch (e) { logErr('recover set ACTIVE failed:', e.message); }
      }
      log(`recovered "${m.title}" (${m.started ? 'active' : 'scheduled'})`);
    } catch (e) { logErr('recover event failed:', e.message); }
  }
}
async function onReady(clientArg) {
  if (clientArg) client = clientArg;
  try { await postPanel(); } catch (e) { logErr('panel posting failed (continuing):', e.message); }
  try {
    for (const guild of listGuilds()) {
      try { await recoverGuildEvents(guild); } catch (e) { logErr('recovery failed for a guild (continuing):', e.message); }
    }
    log(`recovery complete: ${meetings.size} meeting(s) restored`);
  } catch (e) { logErr('recovery failed (continuing):', e.message); }
}

function armWizardTimer(userId, session) {
  if (session.timer) clearTimeout(session.timer);
  session.timer = unref(setTimeout(async () => {
    if (wizards.get(userId) === session && Date.now() - session.lastActivity >= WIZARD_TIMEOUT) {
      for (const msg of session.messages) { try { if (msg?.delete) await msg.delete(); } catch { /* gone */ } }
      wizards.delete(userId);
      log(`wizard timed out for user ${userId}`);
    }
  }, WIZARD_TIMEOUT + 1000));
}
function startWizard(userId, { seedTitle = null, seedMessages = [] } = {}) {
  let s = wizards.get(userId);
  if (s) return s;
  s = {
    userId, step: seedTitle ? 'date' : 'title', title: seedTitle, date: null, start: null,
    end: null, channel: null, messages: [...seedMessages], lastActivity: Date.now(), timer: null,
  };
  wizards.set(userId, s);
  armWizardTimer(userId, s);
  return s;
}
async function wizardSend(session, channel, text, isError = false) {
  const msg = await sendText(channel, isError ? `❌ ${text}` : text);
  if (msg) session.messages.push(msg);
  return msg;
}
async function wizardPrompt(session, channel) {
  if (session.step === 'channel' && !session.vcList) {
    session.vcList = await voiceChannelsForGuild(channel?.guild);
  }
  const ft = (t) => (t ? `${t.hour % 12 || 12}:${String(t.minute).padStart(2, '0')} ${t.hour >= 12 ? 'PM' : 'AM'}` : '');
  const d = session.date ? `${session.date.day}/${session.date.month}/${session.date.year}` : null;
  const head = (n) => `📅 **Meeting Scheduler** - Step ${n}/5\n\n`;
  if (session.step === 'start_time' || session.step === 'end_time') {
    const which = session.step === 'start_time' ? 'start' : 'end';
    const msg = await sendText(channel, { content: timePickerText(session, which), components: timePickerComponents(session, which) });
    if (msg) session.messages.push(msg);
    return msg;
  }
  if (session.step === 'channel') {
    const payload = channelPickerPayload(session);
    const msg = await sendText(channel, payload);
    if (msg) session.messages.push(msg);
    return msg;
  }
  const texts = {
    title: `${head(1)}Hey <@${session.userId}>! Let's schedule your meeting.\n\n📝 **What's the meeting title/topic?**\n_(e.g., "Team Standup")_\n\n_Type \`cancel\` to exit_`,
    date: `${head(2)}Topic: **${session.title}**\n\n📆 **When is the meeting?**\n• \`today\`\n• \`tomorrow\`\n• \`DD/MM\` or \`DD/MM/YYYY\`\n\n_Type \`cancel\` to exit_`,
  };
  return wizardSend(session, channel, texts[session.step] || texts.title);
}
async function abortWizard(userId, channel, notify = true) {
  const s = wizards.get(userId);
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  wizards.delete(userId);
  for (const msg of s.messages) { try { if (msg?.delete) await msg.delete(); } catch { /* gone */ } }
  if (notify && channel) {
    const msg = await sendText(channel, `❌ Meeting scheduling cancelled, <@${userId}>.`);
    if (msg?.delete) unref(setTimeout(() => { msg.delete().catch(() => {}); }, 5000));
  }
}
async function completeWizard(message, userId, session, vc) {
  const startAt = istWallToUtcMs(session.date, session.start);
  const endAt = istWallToUtcMs(session.date, session.end);
  if (startAt <= Date.now()) {
    session.step = 'start_time';
    await wizardSend(session, message.channel, `Start time must be in the future. Current IST: ${istDateString()} ${fmtTime(Date.now())}`, true);
    return wizardPrompt(session, message.channel);
  }
  if (endAt <= startAt) {
    session.step = 'end_time';
    await wizardSend(session, message.channel, 'End time must be after start time. Please re-enter the end time.', true);
    return wizardPrompt(session, message.channel);
  }
  const m = await scheduleMeeting({
    guild: message.guild || listGuilds()[0] || null, title: session.title, vc,
    startAt, endAt, creatorId: userId, scheduleChannel: message.channel,
  });
  await wizardSend(session, message.channel,
    `✅ **Meeting Scheduled Successfully!**\n\n📝 **${m.title}**\n📅 ${fmtDateTime(m.startAt)}\n🕐 ${fmtTime(m.startAt)} - ${fmtTime(m.endAt)} IST\n📍 ${m.channelName}\n\nCheck <#${config.meetingSummaryChannelId}> for details!`);
  if (session.timer) clearTimeout(session.timer);
  wizards.delete(userId);
  const msgs = [...session.messages];
  unref(setTimeout(async () => {
    for (const msg of msgs) { try { if (msg?.delete) await msg.delete(); } catch { /* gone */ } }
  }, 5000));
  return m;
}
async function handleMessage(message) {
  let hadSession = false;
  try {
    if (!message?.channel || !isScheduleChannel(message.channel.id)) return false;
    if (message.author?.bot) return false;
    const userId = message.author?.id || message.authorId;
    if (!userId) return false;
    const content = String(message.content || ''), trimmed = content.trim(), lower = trimmed.toLowerCase();
    let session = wizards.get(userId);
    hadSession = !!session;
    if (session && Date.now() - session.lastActivity >= WIZARD_TIMEOUT) {
      await abortWizard(userId, null, false);
      session = null; hadSession = false;
    }
    if (!session) {
      if (content.startsWith('!') || !trimmed || ['cancel', 'stop', 'exit'].includes(lower)) return false;
      session = startWizard(userId, { seedTitle: trimmed.length > 1 ? trimmed : null, seedMessages: [message] });
      await wizardPrompt(session, message.channel);
      return true;
    }
    session.lastActivity = Date.now();
    session.messages.push(message);
    armWizardTimer(userId, session);
    if (['cancel', 'stop', 'exit'].includes(lower)) { await abortWizard(userId, message.channel); return true; }
    const err = (t) => wizardSend(session, message.channel, t, true);
    if (session.step === 'title') {
      if (!trimmed) { await err('Please enter a meeting title.'); return true; }
      session.title = trimmed; session.step = 'date';
    } else if (session.step === 'date') {
      const date = parseDateInput(trimmed);
      if (!date) { await err('Invalid date. Try: `today`, `tomorrow`, or `DD/MM`'); return true; }
      session.date = date; session.step = 'start_time';
    } else if (session.step === 'start_time') {
      const t = parseTimeOfDay(trimmed);
      if (!t) { await err('Invalid time. Try: `8 PM`, `8:30 PM`, or `20:00`'); return true; }
      session.start = t; session.step = 'end_time';
    } else if (session.step === 'end_time') {
      const t = parseTimeOfDay(trimmed);
      if (!t) { await err('Invalid time. Try: `10 PM`, `10:30 PM`, or `22:00`'); return true; }
      session.end = t; session.step = 'channel';
    } else if (session.step === 'channel') {
      const vcList = session.vcList || await voiceChannelsForGuild(message.guild);
      const vc = resolveVoiceChannel(trimmed, vcList);
      if (!vc) { await err(`Invalid channel. Enter 1-${vcList.length} or a channel name.`); return true; }
      await completeWizard(message, userId, session, vc);
      return true;
    }
    await wizardPrompt(session, message.channel);
    return true;
  } catch (e) { logErr('handleMessage failed:', e.message); return hadSession; }
}

function buildScheduleModal(channels) {
  const vcs = channels && channels.length ? channels : VOICE_CHANNELS;
  const row = (input) => new ActionRowBuilder().addComponents(input);
  const ti = (id, label, ph, req, max) => new TextInputBuilder().setCustomId(id).setLabel(label)
    .setStyle(TextInputStyle.Short).setPlaceholder(ph).setRequired(req).setMaxLength(max);
  return new ModalBuilder().setCustomId('schedule_modal').setTitle('📅 Schedule a Meeting')
    .addComponents(
      row(ti('meeting_topic', 'Meeting Topic', 'Daily Standup', true, 100)),
      row(ti('meeting_channel', `Channel (1-${vcs.length})`,
        vcs.map((c, i) => `${i + 1}=${c.name}`).join(' ').slice(0, 100), true, 30)),
      row(ti('meeting_date', 'Date (DD/MM/YYYY) - blank = today', '25/12/2026', false, 10)),
      row(ti('meeting_start_time', 'Start Time (e.g. 8:00 PM)', '8:00 PM', true, 15)),
      row(ti('meeting_end_time', 'End Time (e.g. 10:00 PM)', '10:00 PM', true, 15)));
}
function getField(i, id) {
  try {
    if (typeof i.fields?.getTextInputValue === 'function') return i.fields.getTextInputValue(id) || '';
    if (typeof i.fields?.get === 'function') { const v = i.fields.get(id); return (typeof v?.value === 'string' ? v.value : v) || ''; }
  } catch { return ''; }
  return '';
}
async function handleModalSubmit(i) {
  const fail = (t) => safeReply(i, { content: `❌ ${t}`, flags: EPH });
  const topic = getField(i, 'meeting_topic').trim();
  if (!topic) return fail('Please enter a meeting topic.');
  const vcList = await voiceChannelsForGuild(i.guild);
  const vc = resolveVoiceChannel(getField(i, 'meeting_channel'), vcList);
  if (!vc) return fail(`Invalid channel. Enter 1-${vcList.length}:\n${vcList.map((c, x) => `${x + 1}. ${c.name}`).join('\n')}`);
  const dateRaw = getField(i, 'meeting_date').trim();
  const date = dateRaw ? parseDateInput(dateRaw) : parseDateInput('today');
  if (!date) return fail('Invalid date format. Use: **DD/MM/YYYY** (or leave blank for today)');
  const start = parseTimeOfDay(getField(i, 'meeting_start_time'));
  if (!start) return fail('Invalid start time format. Use: **8:00 PM** or **20:00**');
  const end = parseTimeOfDay(getField(i, 'meeting_end_time'));
  if (!end) return fail('Invalid end time format. Use: **10:00 PM** or **22:00**');
  const startAt = istWallToUtcMs(date, start), endAt = istWallToUtcMs(date, end);
  if (startAt <= Date.now()) return fail('Start time must be in the future.');
  if (endAt <= startAt) return fail('End time must be after start time.');
  const m = await scheduleMeeting({
    guild: i.guild || listGuilds()[0] || null, title: topic, vc, startAt, endAt,
    creatorId: i.user.id, scheduleChannel: i.channel,
  });
  await safeReply(i, {
    content: `✅ **Meeting scheduled successfully!**\n📝 ${m.title}\n🎙️ ${m.channelName}\n🕐 ${fmtTime(m.startAt)} - ${fmtTime(m.endAt)} IST\n⏱️ Duration: ${durStr(m.endAt - m.startAt)}\n\nAttendance tracking will start automatically.`,
    flags: EPH,
  });
  return true;
}
async function handleViewMeetings(i) {
  const list = [...meetings.values()].sort((a, b) => a.startAt - b.startAt);
  if (!list.length) { await safeReply(i, { content: '📭 No upcoming meetings scheduled.', flags: EPH }); return true; }
  let text = '📋 **MEETINGS**\n\n';
  const buttons = [];
  for (const m of list) {
    text += `${m.started ? '🔴 LIVE' : '📌'} **${m.title}**${m.creatorId === i.user?.id ? ' 👤' : ''}${m.extended ? ' ⏱️ extended' : ''}\n🎙️ ${m.channelName}\n🕐 ${fmtDateTime(m.startAt)} - ${fmtTime(m.endAt)} IST\n\n`;
    if (m.creatorId === i.user?.id && !m.started) {
      const label = m.title.length > 15 ? `${m.title.slice(0, 15)}...` : m.title;
      buttons.push(new ButtonBuilder().setCustomId(`cancel_${m.id}`).setLabel(`❌ ${label}`.slice(0, 80)).setStyle(ButtonStyle.Danger));
    }
  }
  const rows = [];
  for (let x = 0; x < buttons.length; x += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(x, x + 5)));
  await safeReply(i, { content: text.slice(0, 1900), components: rows, flags: EPH });
  return true;
}
async function handleInteraction(i) {
  let handled = false;
  try {
    if (!i) return false;
    const isBtn = typeof i.isButton === 'function' ? i.isButton() : false;
    const isModal = typeof i.isModalSubmit === 'function' ? i.isModalSubmit() : i.customId === 'schedule_modal';
    const isSelect = typeof i.isStringSelectMenu === 'function' ? i.isStringSelectMenu() : false;
    if (isModal && i.customId === 'schedule_modal') { handled = true; return await handleModalSubmit(i); }
    const id = String(i.customId || '');

    if (id.startsWith('mw:')) {
      handled = true;
      const userId = i.user?.id;
      const session = userId ? wizards.get(userId) : null;
      const parts = id.split(':'); // mw, mws|mwe|ch, ...
      if (!session) {
        await safeReply(i, { content: '❌ This scheduling session expired. Start again.', flags: EPH });
        return true;
      }
      if (session.userId !== userId) {
        await safeReply(i, { content: '❌ This is not your scheduling session.', flags: EPH });
        return true;
      }

      // channel picker
      if (parts[1] === 'ch') {
        if (session.step !== 'channel') { await safeReply(i, { content: '❌ This step is no longer active.', flags: EPH }); return true; }
        session.lastActivity = Date.now();
        armWizardTimer(userId, session);
        if (isBtn && parts[2] === 'cancel') {
          await abortWizard(userId, i.channel);
          try { await safeUpdate(i, { content: '❌ Meeting scheduling cancelled.', components: [] }); } catch { /* already deleted */ }
          return true;
        }
        if (isSelect && parts[2] === 'pick') {
          const vcList = session.vcList || await voiceChannelsForGuild(i.guild);
          const vc = resolveVoiceChannel(i.values[0], vcList);
          if (!vc) { await safeReply(i, { content: '❌ Invalid channel. Try again.', flags: EPH }); return true; }
          await safeUpdate(i, { content: `✅ Channel: **${vc.name}**`, components: [] });
          await completeWizard({ guild: i.guild, channel: i.channel, author: i.user }, userId, session, vc);
          return true;
        }
        return true;
      }

      const which = parts[1] === 'mwe' ? 'end' : 'start';
      const expectedStep = which === 'end' ? 'end_time' : 'start_time';
      if (session.step !== expectedStep) {
        await safeReply(i, { content: '❌ This step is no longer active.', flags: EPH });
        return true;
      }
      session.lastActivity = Date.now();
      armWizardTimer(userId, session);

      if (isSelect) {
        const d = getTimeDraft(session, which);
        const field = parts[2];
        if (field === 'hour') d.hour = i.values[0];
        else if (field === 'minute') d.minute = i.values[0];
        else if (field === 'ampm') d.ampm = i.values[0];
        await safeUpdate(i, { content: timePickerText(session, which), components: timePickerComponents(session, which) });
        return true;
      }
      if (isBtn && parts[2] === 'cancel') {
        await abortWizard(userId, i.channel);
        try { await safeUpdate(i, { content: '❌ Meeting scheduling cancelled.', components: [] }); } catch { /* already deleted */ }
        return true;
      }
      if (isBtn && parts[2] === 'save') {
        const t = draftToTime(getTimeDraft(session, which));
        const ft = (x) => `${x.hour % 12 || 12}:${String(x.minute).padStart(2, '0')} ${x.hour >= 12 ? 'PM' : 'AM'}`;
        if (which === 'start') {
          session.start = t;
          session.step = 'end_time';
          await safeUpdate(i, { content: `✅ Start time: **${ft(t)} IST**`, components: [] });
          await wizardPrompt(session, i.channel);
          return true;
        } else {
          if (session.start) {
            const startM = session.start.hour * 60 + session.start.minute;
            const endM = t.hour * 60 + t.minute;
            if (endM <= startM) {
              await safeReply(i, { content: '❌ End time must be after start time. Pick a later time.', flags: EPH });
              return true;
            }
          }
          session.end = t;
          session.step = 'channel';
          await safeUpdate(i, { content: `✅ End time: **${ft(t)} IST**`, components: [] });
          await wizardPrompt(session, i.channel);
          return true;
        }
      }
      return true;
    }

    if (!isBtn && !isSelect && !i.customId) return false;
    if (id === 'schedule_meeting') {
      handled = true;
      await i.showModal(buildScheduleModal(await voiceChannelsForGuild(i.guild)));
      return true;
    }
    if (id === 'start_wizard') {
      handled = true;
      const userId = i.user?.id;
      if (!userId) return true;
      if (wizards.has(userId)) {
        await safeReply(i, { content: '⚠️ You already have an active scheduling session. Complete it or type `cancel` in the schedule channel.', flags: EPH });
        return true;
      }
      await safeReply(i, { content: '✅ Wizard started! Answer the questions in this channel (type `cancel` to exit).', flags: EPH });
      const channel = i.channel || await fetchChannel(config.scheduleMeetChannelId);
      if (channel) await wizardPrompt(startWizard(userId), channel);
      return true;
    }
    if (id === 'view_meetings') { handled = true; return await handleViewMeetings(i); }
    if (id === 'no_cancel') { handled = true; await safeUpdate(i, { content: '✅ Meeting kept. No changes made.', components: [] }); return true; }
    if (id.startsWith('confirm_cancel_')) {
      handled = true;
      const m = meetings.get(id.slice('confirm_cancel_'.length));
      if (!m) { await safeUpdate(i, { content: '❌ That meeting no longer exists.', components: [] }); return true; }
      if (m.creatorId !== i.user?.id) { await safeUpdate(i, { content: '❌ Only the meeting creator can cancel this meeting.', components: [] }); return true; }
      await deleteMeetingAndEvent(m);
      await safeUpdate(i, { content: `✅ Meeting **"${m.title}"** has been cancelled.`, components: [] });
      log(`meeting cancelled by ${i.user?.id}: "${m.title}"`);
      return true;
    }
    if (id.startsWith('cancel_')) {
      handled = true;
      const m = meetings.get(id.slice('cancel_'.length));
      if (!m) { await safeReply(i, { content: '❌ That meeting no longer exists.', flags: EPH }); return true; }
      if (m.creatorId !== i.user?.id) { await safeReply(i, { content: '❌ Only the meeting creator can cancel this meeting.', flags: EPH }); return true; }
      if (m.started) { await safeReply(i, { content: '❌ A meeting that has already started cannot be cancelled here.', flags: EPH }); return true; }
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`confirm_cancel_${m.id}`).setLabel('✅ Yes, Cancel It').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('no_cancel').setLabel('❌ No, Keep It').setStyle(ButtonStyle.Secondary));
      await safeReply(i, { content: `⚠️ Are you sure you want to cancel **"${m.title}"**?`, components: [row], flags: EPH });
      return true;
    }
    return false;
  } catch (e) {
    logErr('handleInteraction failed:', e.message);
    if (handled && i && !i.replied) await safeReply(i, { content: '❌ An error occurred while processing your request.', flags: EPH });
    return handled;
  }
}

async function finalizeLounge(now) {
  if (!lounge) return;
  const state = lounge; lounge = null;
  const duration = now - state.startedAt;
  if (duration < MIN_LOUNGE_MS) return;
  const rows = attendanceRows(state.participants, state.startedAt, now).filter((r) => r.ms >= MIN_LOUNGE_MS);
  if (!rows.length) return;
  const lines = rows.map((r) => {
    const pct = Math.round((r.ms / duration) * 100);
    return `• **${r.name}** - ${hmStr(r.ms)} (${pct}%)${pct >= 95 ? ' ⭐' : ''}`;
  });
  const avg = Math.floor(rows.reduce((s, r) => s + r.ms, 0) / rows.length / 60000);
  const full = rows.filter((r) => r.ms >= duration * 0.95).length;
  const embed = new EmbedBuilder().setTitle('Meeting Summary – Lounge').setColor(0x5865f2)
    .setDescription(`📅 ${fmtDateTime(state.startedAt)}\n🕐 ${fmtTime(now)} IST (${durStr(duration)})\n\n👥 **Attendance:**\n${lines.join('\n')}\n\n📈 **Statistics:**\n• Total participants: ${rows.length}\n• Average attendance: ${avg}m per member\n• Full attendance (95%+): ${full} members`);
  const ch = await fetchChannel(config.meetingSummaryChannelId);
  if (ch?.send) { try { await ch.send({ embeds: [embed] }); } catch (e) { logErr('lounge summary failed:', e.message); } }
  log('lounge summary posted');
}
async function handleVoiceState(oldState, newState) {
  try {
    const user = newState?.member?.user || newState?.user || oldState?.member?.user || oldState?.user;
    if (user?.bot) return false;
    const userId = newState?.member?.id || newState?.user?.id || newState?.id
      || oldState?.member?.id || oldState?.user?.id || oldState?.id;
    if (!userId) return false;
    const name = user?.username || user?.globalName || newState?.member?.displayName || oldState?.member?.displayName || 'Unknown';
    const oldCh = oldState?.channelId ?? oldState?.channel?.id ?? null;
    const newCh = newState?.channelId ?? newState?.channel?.id ?? null;
    if (oldCh === newCh) return false;
    const now = Date.now();
    for (const m of meetings.values()) { // (a) scheduled: switch = leave old + join new
      if (m.channelId !== oldCh && m.channelId !== newCh) continue;
      if (!(m.started || m.extended || !m.endedHandled || now >= m.startAt - PRE_START_TRACK_MS)) continue;
      if (newCh === m.channelId && oldCh !== m.channelId) { openSession(m.attendees, userId, name, now); await dbRecordJoin(m, userId, name, now); }
      if (oldCh === m.channelId && newCh !== m.channelId) { closeSession(m.attendees, userId, now); await dbRecordLeave(m, userId, now); }
    }
    if (newCh === config.loungeVcId && oldCh !== config.loungeVcId) { // (b) lounge join
      if (!lounge) lounge = {
        startedAt: now,
        channelName: newState?.channel?.name || (VOICE_CHANNELS.find((c) => c.id === config.loungeVcId) || {}).name || 'Lounge',
        participants: new Map(),
      };
      openSession(lounge.participants, userId, name, now);
    }
    if (oldCh === config.loungeVcId && newCh !== config.loungeVcId && lounge) { // lounge leave / empty check
      closeSession(lounge.participants, userId, now);
      const hasOpen = [...lounge.participants.values()].some((a) => a.sessions.some((s) => s.leave === null));
      const ch = oldState?.channel || newState?.channel || null;
      if (!hasOpen || (ch?.members && humanMembers(ch).length === 0)) await finalizeLounge(now);
    }
    return true;
  } catch (e) { logErr('handleVoiceState failed:', e.message); return false; }
}

async function deleteBotVoiceEvents(guild) { // only THIS bot's events (creatorId === client.user.id)
  let count = 0;
  try {
    if (!guild?.scheduledEvents?.fetch) return 0;
    const botId = client?.user?.id;
    for (const ev of collectionValues(await guild.scheduledEvents.fetch())) {
      try {
        const mine = !!botId && ev.creatorId === botId;
        const marked = String(ev.description || '').includes(BOT_TAG);
        const voiceish = ev.entityType === GuildScheduledEventEntityType.Voice || ev.entityType == null;
        if (!((mine && (marked || voiceish)) || (marked && (!botId || mine))) || !ev.delete) continue;
        await ev.delete();
        count += 1;
        meetings.delete(ev.id);
      } catch (e) { logErr('deleteBotVoiceEvents: delete failed:', e.message); }
    }
  } catch (e) { logErr('deleteBotVoiceEvents failed:', e.message); }
  return count;
}
function getMeetings() {
  return [...meetings.values()].map((m) => ({
    ...m,
    attendees: new Map([...m.attendees.entries()].map(([k, v]) => [k, { ...v, sessions: v.sessions.map((s) => ({ ...s })) }])),
  }));
}
module.exports = {
  init, onReady, handleMessage, handleInteraction, handleVoiceState,
  deleteBotVoiceEvents, getMeetings,
  parseDMY, parseTimeOfDay, parseDateInput, resolveVoiceChannel, voiceChannelsForGuild, isScheduleChannel, BOT_TAG, // helpers
};
