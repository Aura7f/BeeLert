// New-member welcome: tag the user in the welcome channel. (No auto role.)
const config = require('../config');

function init(client) {
  client.on('guildMemberAdd', async (member) => {
    try {
      if (member.user.bot) return;
      const channel = await client.channels.fetch(config.welcomeChannelId)
        .catch(() => client.channels.cache.get(config.welcomeChannelId));
      if (channel?.send) {
        await channel.send(
          `👋 Hi <@${member.id}>, I'm BeeLert! Welcome to the server!\n\n` +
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
