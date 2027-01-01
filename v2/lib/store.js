// Tiny synchronous JSON file store for local fallbacks (data/).
const fs = require('fs');
const path = require('path');
const config = require('../config');

function file(name) { return path.join(config.dataDir, name); }

function load(name, fallback) {
  try {
    const raw = fs.readFileSync(file(name), 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function save(name, data) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(file(name), JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error(`[store] save ${name} failed:`, err.message);
  }
}

module.exports = { load, save, file };
