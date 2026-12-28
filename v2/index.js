// BeeLert v2 entry point. Composition root only: config, HTTP, Discord
// client, feature wiring, dispatchers, resilient login loop.
// v1 (with programming challenges, voice points, clan audio, dashboards,
// instance lock) is archived in ../v1.
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
try { require('dns').setDefaultResultOrder('ipv4first'); } catch { /* older Node */ }

const http = require('http');
const https = require('https');
const {
  Client, GatewayIntentBits, Partials, Events, ChannelType,
  SlashCommandBuilder, REST, Routes, PermissionsBitField,
} = require('discord.js');

const config = require('./config');
const db = require('./db');
const httpModule = require('./http');
const personalReminders = require('./features/personalReminders');
const aiChat = require('./features/aiChat');
const meetings = require('./features/meetings');
const wishes = require('./features/wishes');
const welcome = require('./features/welcome');
const startup = require('./features/startup');
const commands = require('./features/commands');
const progressReminder = require('./features/progressReminder');
const voiceMonitor = require('./features/voiceMonitor');
const voiceStatusTracker = require('./features/voiceStatusTracker');

const botStatus = { isOnline: false, connectedAt: null, discordError: null };

const client = new Client({
  rest: { api: config.discordApiBase },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildScheduledEvents,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Channel],
});

// ---- HTTP (starts immediately so health works during login) ----
let httpServer = null;
if (config.httpEnabled) {
  const app = httpModule.createApp({ botStatus, getClient: () => client, progressReminder, voiceMonitor });
  httpServer = httpModule.startServer(app, config.port);
  if (config.keepAliveUrl) {
    const pingUrl = `${config.keepAliveUrl.replace(/\/+$/, '')}/ping`;
    setInterval(() => fetch(pingUrl, { headers: { 'User-Agent': 'BeeLertV2-KeepAlive/1.0' } }).catch(() => { }), 10 * 60 * 1000).unref?.();
    console.log(`[KeepAlive] self-pinger -> ${pingUrl} every 10 min`);
  }
} else {
  console.log('[HTTP] disabled (NO_HTTP=true)');
}

// ---- duplicate-event guard (single process) ----
const seenIds = new Set();
function markSeen(id) {
  if (!id || seenIds.has(id)) return false;
  seenIds.add(id);
  if (seenIds.size > 500) seenIds.delete(seenIds.values().next().value);
  return true;
}

// ---- feature init ----
async function initFeatures() {
  welcome.init(client);
  aiChat.init(client);
  wishes.init(client);
  meetings.init(client);
  voiceStatusTracker.init(client);
  try { await personalReminders.init(client); } catch (e) { console.error('[init] personalReminders:', e.message); }
  try { await progressReminder.init(client); } catch (e) { console.error('[init] progressReminder:', e.message); }
  // voiceMonitor recovery needs a logged-in client: deferred to ready.
}

// ---- ready ----
client.once(Events.ClientReady, async () => {
  botStatus.isOnline = true;
  botStatus.connectedAt = new Date().toISOString();
  botStatus.discordError = null;
  console.log(`✅ Logged in as ${client.user.tag} (guilds: ${client.guilds.cache.size})`);
  await startup.sendStartupMessage(client);
  if (config.discordApiBase !== 'https://discord.com/api') {
    console.log(`[Discord] REST proxy base: ${config.discordApiBase}`);
  }
  try {
    const rest = new REST({ version: '10', api: config.discordApiBase }).setToken(config.token);
    await rest.put(Routes.applicationCommands(client.user.id), {
      body: [
        new SlashCommandBuilder()
          .setName('testdm')
          .setDescription('(Admin) Run the 9 PM progress-reminder check now')
          .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
          .addUserOption((o) => o.setName('user').setDescription('Optional: DM only this unposted user').setRequired(false)),
      ],
    });
  } catch (e) { console.warn('[Discord] slash registration failed:', e.message); }
  try { await meetings.onReady(client); } catch (e) { console.error('[Meetings] onReady:', e.message); }
  try { await voiceMonitor.init(client); } catch (e) { console.error('[VoiceMonitor] init:', e.message); }
});

// ---- interactions: meetings buttons/modals + /testdm ----
client.on(Events.InteractionCreate, async (interaction) => {
  if (!markSeen(interaction.id)) return;
  try {
    if (interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu()) {
      if (await meetings.handleInteraction(interaction)) return;
      if (await personalReminders.handleInteraction(interaction)) return;
    }
    if (interaction.isChatInputCommand() && interaction.commandName === 'testdm') {
      const pairs = progressReminder.getPairs();
      if (!pairs.length) { await interaction.reply({ content: 'No progress-reminder pair configured.', ephemeral: true }); return; }
      await interaction.deferReply({ ephemeral: true });
      const target = interaction.options.getUser('user');
      if (target) {
        const status = await progressReminder.getStatus(client);
        const member = status?.[0]?.members?.find((m) => m.userId === target.id);
        if (member?.hasPosted) {
          await interaction.editReply(`${target} already posted today ✅`);
          return;
        }
        await target.send(
          `⏰ **Daily Progress Reminder!**\n\nYou haven't posted today's progress yet — head to <#${pairs[0].communityProgressChannelId}> and share your update! 📝`,
        ).catch(() => { });
        await interaction.editReply(`Sent a reminder DM to ${target}.`);
        return;
      }
      const ok = await progressReminder.runFirstReminderByIndex(client, 0);
      await interaction.editReply(ok ? '9 PM reminder check ran for pair 1.' : 'Reminder check found nothing to send (or pair missing).');
    }
  } catch (e) { console.error('[Interaction] failed:', e.message); }
});

// ---- messages ----
client.on(Events.MessageCreate, async (message) => {
  if (!markSeen(message.id) || message.author.bot) return;
  try {
    if (message.channel.type === ChannelType.DM) {
      const lower = (message.content || '').trim().toLowerCase();
      if (lower === '!help') { await commands.dmHelp(message); return; }
      if (await personalReminders.handleDM(message)) return;
      await aiChat.handleDM(message);
      return;
    }
    const content = message.content || '';
    if (content.startsWith('!')) {
      await commands.handleGuildCommand(message, { wishes, meetings });
      return;
    }
    if (await meetings.handleMessage(message)) return;
    await aiChat.handleGuildMessage(message);
  } catch (e) {
    console.error('[MessageCreate] failed:', e.message);
  }
});

// ---- voice ----
client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  try { await voiceMonitor.handleVoiceStateUpdate(oldState, newState); }
  catch (e) { console.error('[VoiceMonitor] voiceState:', e.message); }
  try { await meetings.handleVoiceState(oldState, newState); }
  catch (e) { console.error('[Meetings] voiceState:', e.message); }
});

// ---- diagnostics ----
client.on('error', (e) => console.error('[Discord] error:', e.message));
client.on('shardDisconnect', (e) => console.warn(`[Discord] shard disconnected (code ${e?.code ?? '?'})`));
process.on('unhandledRejection', (e) => console.error('[Process] unhandledRejection:', e?.message || e));

// ---- login: preflight + retry loop ----
function preflight(token) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(`${config.discordApiBase}/v10/gateway/bot`); }
    catch { return resolve({ ok: false, fatal: true, reason: 'INVALID_API_URL' }); }
    const mod = url.protocol === 'http:' ? http : https;
    const req = mod.request(url, {
      method: 'GET',
      headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (BeeLertV2, 2.0.0)' },
      timeout: 15000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* non-json */ }
        if (res.statusCode === 200) {
          const limit = parsed?.session_start_limit;
          if (limit && limit.remaining <= 0) return resolve({ ok: false, reason: 'SESSION_LIMIT', resetAfterSec: Math.ceil((limit.reset_after || 5000) / 1000) });
          return resolve({ ok: true });
        }
        if (res.statusCode === 401) return resolve({ ok: false, fatal: true, reason: 'TOKEN_INVALID_401' });
        if (res.statusCode === 429) {
          const retryAfterSec = Math.round(Number(res.headers['retry-after'] || parsed?.retry_after) || 5);
          return resolve({ ok: false, reason: 'RATE_LIMITED_429', retryAfterSec, isIpBan: retryAfterSec > 60 });
        }
        if (res.statusCode === 403) return resolve({ ok: false, reason: 'FORBIDDEN_403', isIpBan: true });
        resolve({ ok: false, reason: `HTTP_${res.statusCode}` });
      });
    });
    req.on('timeout', () => req.destroy(new Error('preflight timeout')));
    req.on('error', (e) => resolve({ ok: false, reason: 'NETWORK', message: e.message }));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connectToDiscord() {
  if (!config.token) {
    console.error('💥 BOT_TOKEN missing. Set BOT_TOKEN in env (.env / Render). HTTP stays up for health checks.');
    botStatus.discordError = 'TOKEN_MISSING';
    return false;
  }
  const health = await db.ping();
  console.log(`[DB] ping: configured=${health.configured} connected=${health.connected}${health.error ? ` (${health.error})` : ''}`);
  if (config.discordApiBase !== 'https://discord.com/api') console.log(`[Discord] REST base: ${config.discordApiBase}`);

  let attempt = 0;
  while (true) {
    attempt++;
    console.log(`🔐 Attempting Discord login (Attempt ${attempt})...`);
    const check = await preflight(config.token);
    if (check.fatal) {
      console.error(`💥 Fatal preflight: ${check.reason}. Halting retries until token is fixed.`);
      botStatus.discordError = check.reason;
      return false;
    }
    if (!check.ok) {
      if (check.reason === 'RATE_LIMITED_429' && check.isIpBan) {
        botStatus.discordError = 'HOST_IP_RATE_LIMITED_429';
        console.error('💥 [Discord:429] Host IP rate-limited/banned by Discord (shared-IP penalty).');
        console.error('   Fixes: re-deploy (new IP) / change region / set DISCORD_API_PROXY to any proxy URL (provider-agnostic) in env.');
        const wait = Math.min(60, check.retryAfterSec || 60);
        console.log(`⏳ Waiting ${wait}s before re-check...`);
        await sleep(wait * 1000);
        continue;
      }
      if (check.reason === 'SESSION_LIMIT') {
        console.warn(`⏳ Session start limit reached, waiting ${check.resetAfterSec}s...`);
        await sleep((check.resetAfterSec + 1) * 1000);
        continue;
      }
      botStatus.discordError = check.reason;
      console.warn(`[Preflight] ${check.reason} ${check.message || ''} — backing off...`);
      await sleep(Math.min(60, attempt * 5) * 1000);
      continue;
    }

    try {
      try { await client.destroy(); } catch { /* not logged in yet */ }
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Discord login timed out (90s)')), 90000); });
      await Promise.race([client.login(config.token), timeout]);
      clearTimeout(timer);
      console.log('✅ Discord login successful');
      return true;
    } catch (err) {
      clearTimeout(timer);
      console.error(`❌ Login attempt ${attempt} failed:`, err.message);
      try { await client.destroy(); } catch { /* ignore */ }
      if (/TOKEN_INVALID|An invalid token was provided/.test(err.message || '')) {
        console.error('💥 BOT_TOKEN invalid — update it in env. Halting.');
        botStatus.discordError = 'INVALID_TOKEN';
        return false;
      }
      if (/disallowed intents|4014/.test(err.message || '')) {
        console.error('💥 Disallowed intents (4014): enable Message Content + Server Members intents in the Developer Portal.');
        await sleep(60000);
        continue;
      }
      const backoff = attempt <= 3 ? attempt * 5000 : Math.min(60000, attempt * 5000);
      await sleep(backoff + Math.floor(Math.random() * 1000));
    }
  }
}

// ---- shutdown ----
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] ${signal} received, closing...`);
  try { httpServer?.close(); } catch { /* ignore */ }
  try { await client.destroy(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

(async () => {
  await initFeatures();
  await connectToDiscord();
})();
