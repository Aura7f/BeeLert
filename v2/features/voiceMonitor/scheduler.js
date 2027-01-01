// VoiceMonitor daily report: cron (default 0 23 * * *, Asia/Kolkata) + manual entry point.
const cron = require('node-cron');
const { EmbedBuilder } = require('discord.js');
const { getConfig } = require('./config');
const rootConfig = require('../../config');
const db = require('./db');
const tracker = require('./tracker');
const { istDateString } = require('../../lib/time');

let cronJob = null;
const MEDALS = ['🥇', '🥈', '🥉'];

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return m ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}h`;
  return m ? `${m}m` : '< 1m';
}

// Aggregate sessions into per-user totals: [{userId, displayName, totalSeconds, sessionCount}]
function aggregate(sessions) {
  const byUser = new Map();
  for (const s of sessions) {
    const userId = s.userId || s.discordUserId;
    if (!userId) continue;
    if (!byUser.has(userId)) byUser.set(userId, { userId, displayName: s.displayName || s.username || `user_${userId}`, totalSeconds: 0, sessionCount: 0 });
    const row = byUser.get(userId);
    row.totalSeconds += Number(s.durationSeconds || 0);
    row.sessionCount += 1;
  }
  return [...byUser.values()].filter((r) => r.totalSeconds > 0).sort((a, b) => b.totalSeconds - a.totalSeconds);
}

const leaderboard = (rows) => (rows.length
  ? rows.map((r, i) => `${MEDALS[i] || `**#${i + 1}**`} **${r.displayName}** — ${formatDuration(r.totalSeconds)}`).join('\n')
  : '*No voice activity recorded.*');

function buildReportEmbed(dateIST, sessions) {
  const cfg = getConfig();
  const overall = aggregate(sessions);
  const totalSeconds = overall.reduce((acc, r) => acc + r.totalSeconds, 0);

  const clanSections = cfg.clans.map((clan) => {
    const rows = aggregate(sessions.filter((s) => s.clan === clan.name || String(s.channelId) === String(clan.channelId)));
    return `${clan.emoji} **${clan.name}**\n\n${leaderboard(rows)}`;
  }).join('\n\n');

  const displayDate = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(`${dateIST}T12:00:00+05:30`));

  const description =
    `📅 **${displayDate}**\n\n` +
    `🎙️ **Voice Channel Activity**\n\n${leaderboard(overall)}\n\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `👥 **Active Members:** ${overall.length}\n` +
    `⏱️ **Total Voice Time:** ${formatDuration(totalSeconds)}\n` +
    `🎙️ **Total Sessions:** ${sessions.length}\n\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `🎙️ **CLAN VOICE ACTIVITY**\n\n${clanSections}`;

  const embed = new EmbedBuilder()
    .setTitle('📊 DAILY VOICE ACTIVITY')
    .setDescription(description)
    .setColor(0x00f2fe)
    .setFooter({ text: 'Report Time: 11:00 PM IST' })
    .setTimestamp();

  return { embed, activeMembers: overall.length, totalSeconds, totalSessions: sessions.length };
}

async function generateAndSendDailyReport(client) {
  const cfg = getConfig();
  const dateIST = istDateString();
  const base = { report_date: dateIST };
  try {
    if (await db.hasReportBeenSent(dateIST)) {
      console.log(`[VoiceMonitor] Report for ${dateIST} already sent, skipping`);
      return false;
    }

    await tracker.finalizeDayBoundary();
    const sessions = await db.getSessionsByDate(dateIST);
    const { embed, activeMembers, totalSeconds, totalSessions } = buildReportEmbed(dateIST, sessions);
    const stats = { ...base, total_sessions: totalSessions, active_members: activeMembers, total_duration_seconds: totalSeconds };

    await db.saveReport({ ...stats, status: 'pending' });

    const fail = async (reason) => {
      console.error(`[VoiceMonitor] Report aborted: ${reason}`);
      await db.saveReport({ ...stats, status: 'failed' });
      return false;
    };

    let channel = null;
    try { channel = await client.channels.fetch(cfg.reportChannelId); } catch { channel = null; }
    if (!channel) return fail(`report channel ${cfg.reportChannelId} not found`);
    // Destination: the meeting summary channel (by design — shared report home
    // for meetings + voice monitor), so its guild is exempt from the clan-server
    // check below. Any other report channel must be in the clan server and
    // never the main server.
    const isMeetingSummaryChannel = String(cfg.reportChannelId) === String(rootConfig.meetingSummaryChannelId || '');
    if (!channel.guild || (!isMeetingSummaryChannel && (channel.guild.id !== cfg.clanServerId || channel.guild.id === cfg.mainServerId))) {
      return fail(`report channel guild ${channel.guild?.id || 'none'} != clan server ${cfg.clanServerId} (or is main server)`);
    }

    try {
      const sent = await channel.send({ embeds: [embed] });
      await db.saveReport({ ...stats, status: 'sent', message_id: sent.id });
      console.log(`[VoiceMonitor] Daily report sent for ${dateIST} (msg ${sent.id})`);
      return true;
    } catch (err) {
      return fail(`send failed: ${err.message}`);
    }
  } catch (err) {
    console.error('[VoiceMonitor] generateAndSendDailyReport failed:', err.message);
    try { await db.saveReport({ ...base, status: 'failed' }); } catch { /* local save above is best-effort */ }
    return false;
  }
}

function start(client) {
  if (cronJob) return cronJob;
  const expr = getConfig().reportCron || '0 23 * * *';
  cronJob = cron.schedule(expr, () => { generateAndSendDailyReport(client).catch((e) => console.error('[VoiceMonitor] Cron report failed:', e.message)); }, {
    timezone: 'Asia/Kolkata',
  });
  console.log(`[VoiceMonitor] Daily report cron registered: "${expr}" Asia/Kolkata`);
  return cronJob;
}

module.exports = { start, generateAndSendDailyReport, buildReportEmbed, formatDuration };
