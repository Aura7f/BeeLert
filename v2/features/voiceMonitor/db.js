// VoiceMonitor persistence: local JSON (via lib/store) always, Supabase when configured.
const { load, save } = require('../../lib/store');
const { getClient, isConfigured } = require('../../db');

const SESSIONS_FILE = 'voice-sessions.json';
const REPORTS_FILE = 'voice-reports.json';
const ACTIVE_FILE = 'voice-active.json';

const list = (name) => { const v = load(name, []); return Array.isArray(v) ? v : []; };
const supabase = () => (isConfigured() ? getClient() : null);
const iso = (v) => (v == null ? null : new Date(v).toISOString());

// Accept both the camelCase session shape and raw Supabase snake_case rows.
function normalizeSession(raw) {
  if (!raw) return null;
  return {
    sessionId: raw.sessionId || raw.session_id,
    userId: raw.userId || raw.discordUserId || raw.discord_user_id,
    username: raw.username || '',
    displayName: raw.displayName || raw.display_name || raw.username || '',
    clan: raw.clan || raw.clanName || raw.clan_name || 'UNKNOWN',
    guildId: raw.guildId || raw.guild_id || '',
    channelId: raw.channelId || raw.voiceChannelId || raw.channel_id || raw.voice_channel_id || '',
    channelName: raw.channelName || raw.channel_name || '',
    joinTime: raw.joinTime || raw.join_time || null,
    leaveTime: raw.leaveTime || raw.leave_time || null,
    durationSeconds: Number(raw.durationSeconds ?? raw.duration_seconds ?? 0) || 0,
    sessionDate: raw.sessionDate || raw.session_date || '',
  };
}

function toRow(s) {
  return {
    session_id: s.sessionId,
    discord_user_id: s.userId,
    username: s.username,
    display_name: s.displayName,
    clan_name: s.clan,
    guild_id: s.guildId,
    channel_id: s.channelId,
    channel_name: s.channelName,
    session_date: s.sessionDate,
    join_time: iso(s.joinTime),
    leave_time: iso(s.leaveTime),
    duration_seconds: s.durationSeconds,
  };
}

// Local active-session helpers (persisted on every join/leave/recovery).
function getActiveSessions() { return list(ACTIVE_FILE); }
function saveActiveSessions(sessions) {
  const arr = sessions instanceof Map ? [...sessions.values()] : (sessions || []);
  save(ACTIVE_FILE, arr);
}

// Finalize a session: compute duration, append locally, upsert to Supabase.
async function closeSession(session, leaveTime = Date.now()) {
  const s = normalizeSession(session);
  if (!s || !s.userId) return null;
  const joinMs = Date.parse(s.joinTime) || NaN;
  const leaveMs = leaveTime instanceof Date ? leaveTime.getTime() : (typeof leaveTime === 'number' ? leaveTime : Date.parse(leaveTime));
  const completed = {
    ...s,
    sessionId: s.sessionId || `vsession_${s.userId}_${s.channelId}_${Number.isFinite(joinMs) ? joinMs : leaveMs}`,
    joinTime: iso(s.joinTime),
    leaveTime: iso(leaveMs),
    durationSeconds: Number.isFinite(joinMs) && Number.isFinite(leaveMs)
      ? Math.max(0, Math.floor((leaveMs - joinMs) / 1000))
      : (s.durationSeconds || 0),
  };

  const sessions = list(SESSIONS_FILE);
  const idx = sessions.findIndex((x) => x.sessionId === completed.sessionId);
  if (idx >= 0) sessions[idx] = completed; else sessions.push(completed);
  save(SESSIONS_FILE, sessions);

  const client = supabase();
  if (client) {
    try {
      const { error } = await client.from('daily_voice_monitor_sessions')
        .upsert(toRow(completed), { onConflict: 'session_id' });
      if (error) console.warn('[VoiceMonitor] Session upsert warning:', error.message);
    } catch (err) {
      console.warn('[VoiceMonitor] Session upsert failed (kept locally):', err.message);
    }
  }
  return completed;
}

// Merge Supabase + local rows for a date, deduped by session_id, newest first.
async function getSessionsByDate(dateIST) {
  const byId = new Map();
  const client = supabase();
  if (client) {
    try {
      const { data, error } = await client.from('daily_voice_monitor_sessions')
        .select('*').eq('session_date', dateIST);
      if (!error && data) for (const row of data) { const s = normalizeSession(row); if (s?.sessionId) byId.set(s.sessionId, s); }
    } catch (err) {
      console.warn('[VoiceMonitor] getSessionsByDate Supabase failed (using local):', err.message);
    }
  }
  for (const raw of list(SESSIONS_FILE)) {
    const s = normalizeSession(raw);
    if (s && s.sessionDate === dateIST && s.sessionId && !byId.has(s.sessionId)) byId.set(s.sessionId, s);
  }
  return [...byId.values()].sort((a, b) => (Date.parse(b.joinTime) || 0) - (Date.parse(a.joinTime) || 0));
}

function normalizeReport(raw) {
  if (!raw) return null;
  const status = raw.status || (raw.sent_at ? 'sent' : null);
  return {
    report_date: raw.report_date || raw.reportDate,
    total_sessions: Number(raw.total_sessions ?? raw.totalSessions ?? raw.totalSessionsCount ?? 0),
    active_members: Number(raw.active_members ?? raw.activeMembers ?? raw.activeMembersCount ?? 0),
    total_duration_seconds: Number(raw.total_duration_seconds ?? raw.totalDurationSeconds ?? raw.totalSeconds ?? 0),
    status: status || 'pending',
    message_id: raw.message_id || raw.messageId || null,
    sent_at: raw.sent_at || raw.sentAt || null,
  };
}

async function getReportLog(dateIST) {
  const client = supabase();
  if (client) {
    try {
      const { data, error } = await client.from('daily_voice_report_logs')
        .select('*').eq('report_date', dateIST).limit(1);
      if (!error && data?.length) return normalizeReport(data[0]);
    } catch { /* fall through to local */ }
  }
  return normalizeReport(list(REPORTS_FILE).find((r) => (r.report_date || r.reportDate) === dateIST) || null);
}

async function hasReportBeenSent(dateIST) {
  const log = await getReportLog(dateIST);
  return log?.status === 'sent';
}

// Upsert a report row (status pending|sent|failed) locally + to Supabase.
async function saveReport(report) {
  const r = normalizeReport(report || {});
  if (!r.report_date) return null;
  r.sent_at = r.status === 'sent' ? (r.sent_at || new Date().toISOString()) : r.sent_at;

  const reports = list(REPORTS_FILE);
  const idx = reports.findIndex((x) => (x.report_date || x.reportDate) === r.report_date);
  const merged = idx >= 0 ? { ...normalizeReport(reports[idx]), ...r, message_id: r.message_id || normalizeReport(reports[idx]).message_id } : r;
  if (idx >= 0) reports[idx] = merged; else reports.push(merged);
  save(REPORTS_FILE, reports);

  const client = supabase();
  if (client) {
    try {
      const { error } = await client.from('daily_voice_report_logs').upsert({
        report_date: r.report_date,
        total_sessions: r.total_sessions,
        active_members: r.active_members,
        total_duration_seconds: r.total_duration_seconds,
        status: r.status,
      }, { onConflict: 'report_date' });
      if (error) console.warn('[VoiceMonitor] Report upsert warning:', error.message);
    } catch (err) {
      console.warn('[VoiceMonitor] Report upsert failed (kept locally):', err.message);
    }
  }
  return merged;
}

module.exports = {
  closeSession,
  getSessionsByDate,
  hasReportBeenSent,
  saveReport,
  getReportLog,
  getActiveSessions,
  saveActiveSessions,
  normalizeSession,
};
