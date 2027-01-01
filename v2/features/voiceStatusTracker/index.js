// VC status tracker composition root. Raw gateway listener is idempotent.
// TODO(owner): monitored channels + log destination at config.vcStatusTracker.
const rootConfig = require('../../config');
const tracker = require('./tracker');
const parser = require('./parser');
const audit = require('./audit');
const logger = require('./logger');

let initialized = false;

function init(client) {
  if (!client) { console.warn('[VCStatus] init skipped: no client'); return tracker; }
  if (initialized) return tracker;
  initialized = true;

  const handler = (packet) => {
    tracker.handleStatusChange(client, packet).catch((err) => console.error('[VCStatus] handler failed:', err.message));
  };

  if (typeof client.ws?.on === 'function') {
    client.ws.on('VOICE_CHANNEL_STATUS_UPDATE', handler);
  } else if (typeof client.on === 'function') {
    // Fallback for clients without a ws emitter: raw packets carry packet.t.
    const { Events } = require('discord.js');
    client.on(Events.Raw, (packet) => { if (packet?.t === 'VOICE_CHANNEL_STATUS_UPDATE') handler(packet); });
  } else {
    console.warn('[VCStatus] client has no ws.on / on, listener not registered');
  }

  const cfg = rootConfig.vcStatusTracker || {};
  console.log(`[VCStatus] Initialized (enabled=${Boolean(cfg.enabled)}, monitored=${(cfg.channelIds || []).join(',') || 'none'}, log=${cfg.logChannelId})`);
  return tracker;
}

module.exports = {
  init,
  config: rootConfig.vcStatusTracker,
  tracker,
  parser,
  audit,
  logger,
};
