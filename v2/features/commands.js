// Guild prefix commands: !help, !status, !checkbirthday, !deleteevents (admin).
const config = require('../config');
const { istParts } = require('../lib/time');

const GUILD_HELP =
  '🤖 **BeeLert commands**\n' +
  '• `!help` — this help\n' +
  '• `!status` — bot status + next 9 PM check\n' +
  '• `!checkbirthday` — today\'s birthday wishes / list birthdays\n' +
  '• Meeting scheduling — use the buttons in the schedule channel\n' +
  '• Chat with me — mention me (@BeeLert) anywhere, or talk in the AI channel\n' +
  '• Daily reminders — DM me `!reminder` or say "remind me at 9 PM"\n' +
  '• `!deleteevents` — (admin) delete this bot\'s scheduled voice events';

const DM_HELP =
  '👋 **BeeLert DM commands**\n' +
  '• `!reminder` — set a daily reminder (guided setup)\n' +
  '• Or just say: "remind me at 9 PM" / "remind me at 8:30 PM to study"\n' +
  '• `!status` — show your reminder\n' +
  '• `!pause` / `!resume` — pause or resume it\n' +
  '• `!change time`, `!change message`, `!stop`\n' +
  '• `!clear` — clear our AI conversation memory\n' +
  '• Anything else — just chat, I\'ll reply with AI ✨';

function nextNinePmIST() {
  const p = istParts();
  const y = Number(p.year), m = Number(p.month), d = Number(p.day);
  let target = Date.UTC(y, m - 1, d, 15, 30); // 21:00 IST = 15:30 UTC
  if (Date.now() >= target) target += 24 * 60 * 60 * 1000;
  return target;
}

const isAdmin = (message) =>
  message.member?.permissions?.has?.(['Administrator', 'ManageGuild', 'ManageMessages']);

// Returns true when a guild prefix command was handled.
async function handleGuildCommand(message, ctx) {
  const content = (message.content || '').trim();
  const lower = content.toLowerCase();
  const cmd = lower.split(/\s+/)[0];

  if (cmd === '!help') {
    await message.reply(GUILD_HELP).catch(() => {});
    return true;
  }
  if (cmd === '!status') {
    const p = istParts();
    const mins = Math.max(0, Math.round((nextNinePmIST() - Date.now()) / 60000));
    await message.reply(
      `🤖 **BeeLert status**\n` +
      `🕐 IST now: ${p.hour}:${p.minute} (${p.day}/${p.month}/${p.year})\n` +
      `⏭️ Next 9:00 PM progress check in ${Math.floor(mins / 60)}h ${mins % 60}m\n` +
      `📢 Updates channel: <#${config.generalChannelId}>\n` +
      `🎭 Role: ${config.roleName}`,
    ).catch(() => {});
    return true;
  }
  if (cmd === '!checkbirthday') {
    await ctx.wishes.checkBirthdays(message.client, message.channel);
    return true;
  }
  if (cmd === '!deleteevents') {
    if (!isAdmin(message)) {
      await message.reply('⛔ Admins only.').catch(() => {});
      return true;
    }
    const count = await ctx.meetings.deleteBotVoiceEvents(message.guild);
    await message.reply(`🗑️ Deleted ${count} scheduled event(s) created by this bot.`).catch(() => {});
    return true;
  }
  return false;
}

module.exports = { handleGuildCommand, dmHelp: (m) => m.reply(DM_HELP).catch(() => {}), GUILD_HELP, DM_HELP };
