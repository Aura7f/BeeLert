// OpenRouter AI client: ordered free-model fallback, one retry on transient
// 429/5xx, remembers unavailable models. Stateless - callers own history.
const config = require('./config');

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const MODELS = [...new Set([
  config.openRouter.model,
  'openrouter/free',
  'liquid/lfm-2.5-2.6b:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nex-agi/nex-n2.5-pro:free',
].filter(Boolean))];
const unavailable = new Set();
let lastLogKey = '';
let lastLogAt = 0;

const isConfigured = () => Boolean(config.openRouter.apiKey);

function logError(context, message) {
  const now = Date.now();
  const key = `${context}:${message}`;
  if (key !== lastLogKey || now - lastLogAt > 30000) {
    console.error(`[OpenRouter] ${context}: ${message}`);
    lastLogKey = key;
    lastLogAt = now;
  }
}

async function chat(messages, maxTokens = 500) {
  if (!isConfigured()) throw new Error('OpenRouter API key is not configured');
  let candidates = MODELS.filter((m) => !unavailable.has(m));
  if (!candidates.length) { unavailable.clear(); candidates = ['openrouter/free']; }
  let lastError = null;

  for (const model of candidates) {
    const limits = maxTokens > 300 ? [Math.min(maxTokens, 500), 300] : [maxTokens];
    for (const limit of limits) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${config.openRouter.apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': 'https://github.com/Byte-Bash-Blitz/BeeLert',
              'X-Title': 'BeeLert Discord Bot',
            },
            body: JSON.stringify({ model, messages, max_tokens: limit, temperature: 0.7 }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const msg = data.error?.message || `HTTP ${res.status}`;
            lastError = new Error(msg);
            const gone = res.status === 404 || /unavailable for free|slug instead|not found|does not exist/.test(msg);
            if (gone) { unavailable.add(model); logError('Model unavailable', `${model}: ${msg}`); break; }
            if ((res.status === 429 || res.status >= 500) && attempt < 2) { await new Promise((r) => setTimeout(r, 1000)); continue; }
            break;
          }
          const content = data.choices?.[0]?.message?.content;
          if (content) return content;
        } catch (err) {
          lastError = err;
          if (attempt < 2) await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (unavailable.has(model)) break;
    }
  }
  logError('All models failed', lastError?.message || 'unknown');
  throw lastError || new Error('OpenRouter request failed');
}

const ask = (question, system, maxTokens = 500) =>
  chat([
    ...(system ? [{ role: 'system', content: system }] : []),
    { role: 'user', content: question },
  ], maxTokens);

// history: [{role, content}] prior turns (without system). Returns reply text.
async function askWithHistory(history, userText, system, maxTokens = 500) {
  return chat([
    ...(system ? [{ role: 'system', content: system }] : []),
    ...history,
    { role: 'user', content: userText },
  ], maxTokens);
}

module.exports = { isConfigured, chat, ask, askWithHistory };
