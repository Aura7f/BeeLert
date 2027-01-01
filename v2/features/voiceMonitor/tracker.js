// VoiceMonitor tracker: in-memory active sessions, persisted to voice-active.json.
const { getConfig } = require('./config');
const db = require('./db');
const { istDateString, addDays } = require('../../lib/time');

const activeSessions = new Map(); // userId -> session
const persistActive = () => db.saveActiveSessions([...activeSessions.values()]);
const clanFor = (channelId) => getConfig().CHANNEL_TO_CLAN.get(String(channelId || '')) || null;

// state may be a VoiceState (state.member) or a GuildMember directly.
function getMemberNames(stateOrMember, userId) {
  const member = stateOrMember?.member || stateOrMember || null;
  const id = userId || member?.id || stateOrMember?.id || 'unknown';
  const username = member?.user?.username || member?.username || `user_${id}`;
  const displayName = member?.displayName || member?.user?.displayName || username;
  return { username, displayName };
}

const isBotState = (state) => Boolean(state?.member?.user?.bot || state?.member?.bot);

function makeSession(userId, channelId, joinMs, stateOrMember, overrides = {}) {
  const cfg = getConfig();
  const clan = clanFor(channelId);
  const { username, displayName } = getMemberNames(stateOrMember, userId);
  const join = new Date(joinMs);
  return {
    sessionId: `vsession_${userId}_${channelId}_${joinMs}`,
    userId,
    username,
    displayName,
    clan: clan?.name || overrides.clan || 'UNKNOWN',
    guildId: stateOrMember?.guild?.id || stateOrMember?.guildId || overrides.guildId || cfg.mainServerId,
    channelId: String(channelId),
    channelName: stateOrMember?.channel?.name || stateOrMember?.channelName || clan?.name || '',
    joinTime: join.toISOString(),
    sessionDate: overrides.sessionDate || istDateString(join),
    ...overrides,
  };
}

async function leaveSession(userId, leaveMs = Date.now()) {
  const active = activeSessions.get(userId);
  if (!active) return null;
  activeSessions.delete(userId);
  const completed = await db.closeSession(active, leaveMs);
  persistActive();
  if (completed) console.log(`[VoiceMonitor] ${completed.clan} leave: ${completed.displayName} (${completed.durationSeconds}s)`);
  return completed;
}

async function joinSession(userId, state, joinMs = Date.now()) {
  if (activeSessions.has(userId)) await leaveSession(userId, joinMs); // close existing first
  const session = makeSession(userId, state.channelId, joinMs, state);
  activeSessions.set(userId, session);
  persistActive();
  console.log(`[VoiceMonitor] ${session.clan} join: ${session.displayName} in ${session.channelId}`);
  return session;
}

async function handleVoiceStateUpdate(oldState, newState) {
  try {
    if (!oldState || !newState) return;
    if (oldState.channelId === newState.channelId) return; // mute/deafen/share etc.
    if (isBotState(newState) || isBotState(oldState)) return;

    const userId = newState.id || oldState.id;
    const wasMonitored = Boolean(oldState.channelId) && getConfig().isMonitoredVc(oldState.channelId);
    const isMonitored = Boolean(newState.channelId) && getConfig().isMonitoredVc(newState.channelId);
    if (!wasMonitored && !isMonitored) return;

    const now = Date.now();
    if (wasMonitored && isMonitored) { // monitored -> monitored = leave + join
      await leaveSession(userId, now);
      await joinSession(userId, newState, now);
    } else if (isMonitored) {
      await joinSession(userId, newState, now);
    } else {
      await leaveSession(userId, now);
    }
  } catch (err) {
    console.error('[VoiceMonitor] handleVoiceStateUpdate failed:', err.message);
  }
}

// Restore sessions on startup: reuse persisted joinTime/sessionId when the user
// is still in the same channel, otherwise start fresh; finalize leftovers.
async function recoverOnStartup(client) {
  try {
    const cfg = getConfig();
    const persisted = new Map();
    for (const raw of db.getActiveSessions()) {
      const s = db.normalizeSession(raw);
      if (s?.userId) persisted.set(String(s.userId), s);
    }
    const connected = new Set();
    const now = Date.now();

    for (const clan of cfg.clans) {
      let channel = null;
      try { channel = await client.channels.fetch(clan.channelId); } catch { channel = null; }
      if (!channel?.members) continue;
      for (const member of channel.members.values()) {
        if (member?.user?.bot) continue;
        const userId = String(member.id);
        connected.add(userId);
        const prev = persisted.get(userId);
        const sameChannel = prev && prev.channelId === clan.channelId;
        const joinMs = sameChannel && Date.parse(prev.joinTime) ? Date.parse(prev.joinTime) : now;
        const session = makeSession(userId, clan.channelId, joinMs, member, {
          guildId: channel.guild?.id || cfg.mainServerId,
          channelName: channel.name || clan.name,
          sessionDate: sameChannel && prev.sessionDate ? prev.sessionDate : undefined,
        });
        if (sameChannel && prev.sessionId) session.sessionId = prev.sessionId;
        activeSessions.set(userId, session);
      }
    }

    for (const [userId, prev] of persisted) {
      if (!connected.has(userId)) await db.closeSession(prev, now);
    }
    persistActive();
    console.log(`[VoiceMonitor] Startup recovery: ${activeSessions.size} active session(s) restored`);
  } catch (err) {
    console.error('[VoiceMonitor] recoverOnStartup failed:', err.message);
  }
}

// 23:00 IST rollover: close today's segment at the boundary, restart still-
// connected users for the next IST day. Returns the number finalized.
// Optional boundaryTime (ms/Date/ISO) for tests/manual runs; a future default
// boundary is clamped to now (manual mid-day runs just restart same-day).
async function finalizeDayBoundary(boundaryTime) {
  const explicitMs = boundaryTime == null ? null
    : (typeof boundaryTime === 'number' ? boundaryTime : new Date(boundaryTime).getTime());
  let finalized = 0;

  for (const [userId, active] of [...activeSessions.entries()]) {
    const closedDate = active.sessionDate || istDateString(new Date(active.joinTime));
    const boundaryMs = Date.parse(`${closedDate}T23:00:00+05:30`);
    let leaveMs = explicitMs ?? boundaryMs;
    if (explicitMs == null && leaveMs > Date.now()) leaveMs = Date.now();
    if (!Number.isFinite(leaveMs)) leaveMs = Date.now();
    const reachedBoundary = Number.isFinite(boundaryMs) && leaveMs >= boundaryMs;

    await db.closeSession(active, leaveMs);
    finalized += 1;

    activeSessions.set(userId, {
      ...active,
      sessionId: `vsession_${userId}_${active.channelId}_${leaveMs}`,
      joinTime: new Date(leaveMs).toISOString(),
      sessionDate: reachedBoundary ? addDays(closedDate, 1) : closedDate,
    });
  }
  persistActive();
  console.log(`[VoiceMonitor] Day boundary finalized ${finalized} session(s)`);
  return finalized;
}

module.exports = {
  handleVoiceStateUpdate,
  recoverOnStartup,
  finalizeDayBoundary,
  getMemberNames,
  getActiveSessions: () => activeSessions,
  activeSessions,
};
