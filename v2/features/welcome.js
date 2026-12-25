// New-member welcome: auto-assign guest role + post welcome message.
const config = require('../config');

function init(client) {
  client.on('guildMemberAdd', async (member) => {
    try {
      if (member.user.bot) return;
      if (config.guestRoleId) {
        await member.roles.add(config.guestRoleId).catch((e) => console.warn('[Welcome] role add:', e.message));
      }
      const channel = await client.channels.fetch(config.welcomeChannelId)
        .catch(() => client.channels.cache.get(config.welcomeChannelId));
      if (channel?.send) {
        await channel.send(
          `👋 Welcome <@${member.id}> to the server!\n\n` +
          'Glad to have you here. Post your daily progress in the progress channel, and feel free to ask doubts in chat. 🚀',
        );
      }
    } catch (err) {
      console.error('[Welcome] guildMemberAdd failed:', err.message);
    }
  });
  console.log('[Welcome] listener registered');
}

module.exports = { init };
