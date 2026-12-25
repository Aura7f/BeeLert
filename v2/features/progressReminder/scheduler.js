// Per-pair cron jobs at each pair's times (Asia/Kolkata, HHMM-validated
// with defaults) plus one midnight job resetting local daily state.
const featureConfig = require('./config');
const state = require('./state');
const notifier = require('./notifier');
const { isValidHHMM } = require('../../lib/time');
let cron = null;
try { cron = require('node-cron'); } catch (err) { console.warn('[ProgressReminder] node-cron unavailable, scheduler disabled:', err.message); }

function cronPattern(time, fallback) {
  const t = isValidHHMM(time) ? time : fallback;
  if (t !== time) console.warn(`[ProgressReminder] Invalid time "${time}", falling back to "${fallback}"`);
  const [h, m] = t.split(':').map(Number);
  return `${m} ${h} * * *`;
}
function schedule(pattern, label, fn) {
  cron.schedule(pattern, async () => { try { await fn(); } catch (err) { console.error(`[ProgressReminder] ${label} job failed:`, err.message); } }, { scheduled: true, timezone: 'Asia/Kolkata' });
  console.log(`[ProgressReminder] Scheduled ${label}: cron "${pattern}" (Asia/Kolkata)`);
}

let started = false;
function start(client) {
  const pairs = featureConfig.getPairs();
  if (!pairs?.length) { console.log('[ProgressReminder] No pairs configured - scheduler not started'); return; }
  if (started) { console.log('[ProgressReminder] Scheduler already started - skipping'); return; }
  if (!cron) return;
  started = true;
  pairs.forEach((pair, i) => {
    const n = i + 1;
    schedule(cronPattern(pair.firstReminderTime, '21:00'), `pair ${n} first reminder`, () => notifier.runFirstReminder(client, pair));
    schedule(cronPattern(pair.secondReminderTime, '23:00'), `pair ${n} second reminder`, () => notifier.runSecondReminder(client, pair));
    schedule(cronPattern(pair.inactiveAlertTime, '10:00'), `pair ${n} inactive alert`, () => notifier.runInactiveAlert(client, pair));
  });
  schedule('0 0 * * *', 'midnight state reset', () => state.resetStateForNewDay());
  console.log('[ProgressReminder] Scheduler started');
}
module.exports = { start, startScheduler: start };
