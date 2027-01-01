// VoiceMonitor composition root. The app's voice-state dispatcher calls
// handleVoiceStateUpdate; init wires config override, recovery, and the cron.
const config = require('./config');
const db = require('./db');
const tracker = require('./tracker');
const scheduler = require('./scheduler');

async function init(client) {
  try {
    await config.loadDatabaseConfig();
    await tracker.recoverOnStartup(client);
    scheduler.start(client);
    console.log(`[VoiceMonitor] Initialized. Monitoring: ${config.getConfig().clans.map((c) => c.name).join(', ')}`);
  } catch (err) {
    console.error('[VoiceMonitor] init failed:', err.message);
  }
}

module.exports = {
  init,
  handleVoiceStateUpdate: tracker.handleVoiceStateUpdate,
  getSessionsByDate: db.getSessionsByDate,
  getConfig: config.getConfig,
  generateAndSendDailyReport: scheduler.generateAndSendDailyReport,
  config,
  db,
  tracker,
  scheduler,
};
