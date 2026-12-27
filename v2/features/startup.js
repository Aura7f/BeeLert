// Deploy/startup announcement: one message when the bot comes online.
const config = require('../config');
const { istParts } = require('../lib/time');

let sent = false;

async function sendStartupMessage(client) {
  if (sent) return false;
  sent = true; // once per process - no duplicates on reconnects
  try {
    const channel = await client.channels.fetch(config.startupChannelId)
      .catch(() => client.channels.cache?.get?.(config.startupChannelId));
    if (!channel?.send) {
      console.warn(`[Startup] announcement channel ${config.startupChannelId} unavailable`);
      return false;
    }
    const p = istParts();
    await channel.send(
      `🚀 **BeeLert v2 deployed & online!**\n\n` +
      `🕐 ${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute} IST\n` +
      'All systems ready — reminders, meetings, AI chat, voice tracking active. ✅',
    );
    console.log('[Startup] deploy announcement sent');
    return true;
  } catch (err) {
    console.warn('[Startup] announcement failed:', err.message);
    return false;
  }
}

module.exports = { sendStartupMessage, _test: { reset: () => { sent = false; } } };
