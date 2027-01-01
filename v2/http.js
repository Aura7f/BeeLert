// Express HTTP surface: /ping, /health, /status, /terms, /privacy,
// GET / (service info), and the progress-reminder API mount.
const path = require('path');
const express = require('express');
const db = require('./db');
const config = require('./config');
const { istDateString } = require('./lib/time');

function createApp(ctx) {
  const { botStatus, getClient, progressReminder, voiceMonitor } = ctx;
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  app.get('/ping', (req, res) => res.status(200).send('PONG'));

  app.get('/health', async (req, res) => {
    const health = await db.ping();
    res.status(200).json({
      status: 'OK',
      version: 2,
      botOnline: Boolean(botStatus.isOnline),
      database: health,
      uptime: botStatus.connectedAt
        ? Math.floor((Date.now() - new Date(botStatus.connectedAt).getTime()) / 1000)
        : 0,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/status', async (req, res) => {
    const health = await db.ping();
    const client = getClient?.();
    res.status(200).json({
      status: 'OK',
      version: 2,
      botOnline: Boolean(botStatus.isOnline),
      discordError: botStatus.discordError || null,
      connectedAt: botStatus.connectedAt,
      guilds: client?.guilds?.cache?.size ?? null,
      database: { ...health, configured: db.isConfigured() },
      progressPairs: progressReminder?.getPairs?.().length ?? 0,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/', (req, res) => {
    res.status(200).json({
      service: 'BeeLert v2',
      botOnline: Boolean(botStatus.isOnline),
      endpoints: ['/ping', '/health', '/status', '/terms', '/privacy', '/api/progress-reminder/status'],
    });
  });

  app.get('/terms', (req, res) => res.sendFile(path.resolve(__dirname, 'public/terms.html')));
  app.get('/terms-of-service', (req, res) => res.redirect(301, '/terms'));
  app.get('/privacy', (req, res) => res.sendFile(path.resolve(__dirname, 'public/privacy.html')));
  app.get('/privacy-policy', (req, res) => res.redirect(301, '/privacy'));
  app.use(express.static(path.join(__dirname, 'public')));

  // ---- progress reminder API ----
  if (progressReminder) {
    const router = express.Router();

    router.get('/status', async (req, res) => {
      try {
        const status = await progressReminder.getStatus(getClient());
        res.json({ success: true, dbConfigured: db.isConfigured(), botOnline: Boolean(botStatus.isOnline), pairs: status });
      } catch (err) {
        res.status(500).json({ success: false, error: err.message });
      }
    });

    router.get('/database-logs', async (req, res) => {
      try {
        const logs = await progressReminder.getDatabaseLogs();
        let voice = null;
        if (voiceMonitor?.getSessionsByDate) {
          const today = istDateString();
          const sessions = await voiceMonitor.getSessionsByDate(today).catch(() => []);
          voice = { date: today, sessionCount: sessions.length };
        }
        res.json({ success: true, ...logs, voice });
      } catch (err) {
        res.status(500).json({ success: false, error: err.message });
      }
    });

    router.post('/trigger', async (req, res) => {
      // Guarded only when ADMIN_SECRET is configured.
      if (config.adminSecret) {
        const key = req.headers['x-admin-key'] || req.body?.adminKey;
        if (key !== config.adminSecret) return res.status(401).json({ success: false, error: 'unauthorized' });
      }
      const { pairIndex = 0, type } = req.body || {};
      const client = getClient();
      if (!client) return res.status(503).json({ success: false, error: 'bot client not ready' });
      try {
        let ok = false;
        if (type === 'first') ok = await progressReminder.runFirstReminderByIndex(client, pairIndex);
        else if (type === 'second') ok = await progressReminder.runSecondReminderByIndex(client, pairIndex);
        else if (type === 'inactive') ok = await progressReminder.runInactiveAlertByIndex(client, pairIndex);
        else return res.status(400).json({ success: false, error: 'type must be first|second|inactive' });
        res.json({ success: Boolean(ok), pairIndex, type });
      } catch (err) {
        res.status(500).json({ success: false, error: err.message });
      }
    });

    app.use('/api/progress-reminder', router);
  }

  return app;
}

function startServer(app, port) {
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[HTTP] BeeLert v2 listening on 0.0.0.0:${port}`);
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`[HTTP] Port ${port} in use, retrying on ${port + 1}...`);
      startServer(app, port + 1);
    } else {
      console.error('[HTTP] Server error:', err.message);
    }
  });
  return server;
}

module.exports = { createApp, startServer };
