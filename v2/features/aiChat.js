// AI chat: DM free-chat with per-user memory, GEMINI_CHANNEL_ID channel chat,
// and @mention chat. Max 20 messages/context, 6h expiry, >1900 chars split.
const ai = require('../ai');
const config = require('../config');

const MAX_MSGS = 20;
const EXPIRY_MS = 6 * 60 * 60 * 1000;
const DELETE_AFTER_MS = 24 * 60 * 60 * 1000;
const histories = new Map(); // key -> {messages:[{role,content}], updatedAt}
let clientRef = null;

function getHistory(key) {
  const h = histories.get(key);
  if (!h) return [];
  if (Date.now() - h.updatedAt > EXPIRY_MS) { histories.delete(key); return []; }
  return h.messages;
}
function addHistory(key, role, content) {
  const h = histories.get(key) || { messages: [], updatedAt: 0 };
  h.messages.push({ role, content });
  while (h.messages.length > MAX_MSGS) h.messages.shift();
  h.updatedAt = Date.now();
  histories.set(key, h);
}
const clearHistory = (key) => histories.delete(key);

function splitText(text, limit = 1900) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = Math.max(rest.lastIndexOf('\n\n', limit), rest.lastIndexOf('. ', limit), rest.lastIndexOf('\n', limit), rest.lastIndexOf(' ', limit));
    if (cut < limit * 0.4) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

function scheduleDelete(msg) {
  if (!msg?.delete) return;
  const t = setTimeout(() => msg.delete().catch(() => {}), DELETE_AFTER_MS);
  t.unref?.();
}

async function sendSplit(channel, text) {
  const parts = splitText(text);
  const sent = [];
  for (let i = 0; i < parts.length; i++) {
    const label = parts.length > 1 ? `\n[Part ${i + 1}/${parts.length}]` : '';
    try { sent.push(await channel.send(parts[i] + label)); } catch (e) { console.error('[AIChat] send failed:', e.message); }
  }
  return sent;
}

const THANGGLISH = `You are BeeLert, a friendly Discord community bot. Reply in Thanglish (Tamil written in English letters) mixed with English, casual and friendly like talking to a close friend - use words like "machi" and "da" naturally but not excessively. Keep answers concise and helpful. NEVER use triple-backtick code blocks in your replies.`;

const DM_FALLBACK = "👋 Hi! I'm BeeLert, your productivity assistant!\n\nType `!help` to see all commands or `!reminder` to set up daily reminders!";

async function handleDM(message) {
  const userId = message.author.id;
  const content = (message.content || '').trim();
  if (content.toLowerCase() === '!clear') {
    clearHistory(userId);
    await message.reply('🗑️ Conversation history cleared! Starting fresh.');
    return true;
  }
  if (content.startsWith('!')) return false;
  const key = userId;
  const isFirst = getHistory(key).length === 0;
  const system = isFirst
    ? `You are BeeLert, a friendly Discord productivity bot. This is the user's FIRST chat with you.\n\nIMPORTANT: Mention once that they can say "remind me at 9 PM" or type !reminder to set up daily reminders.\n\nFEATURES: Daily reminders (natural language or !reminder), Meeting scheduling, AI chat with memory\nCOMMANDS: !reminder, !help, !status, !clear\n\nRespond naturally, mention the reminder feature briefly, keep under 100 words.`
    : 'You are BeeLert, a friendly Discord productivity bot assistant. You remember our conversation. Respond naturally and helpfully. Be conversational and concise (under 80 words).';
  try {
    await message.channel.sendTyping?.().catch(() => {});
    addHistory(key, 'user', content);
    const reply = await ai.askWithHistory(getHistory(key).slice(0, -1), content, system);
    addHistory(key, 'assistant', reply);
    const sent = await sendSplit(message.channel, reply);
    sent.forEach(scheduleDelete);
  } catch (err) {
    console.error('[AIChat] DM error:', err.message);
    await message.reply(DM_FALLBACK).catch(() => {});
  }
  return true;
}

async function handleGuildMessage(message) {
  // Gemini channel chat (shared per-channel history)
  if (config.geminiChannelId && message.channel.id === config.geminiChannelId && !message.content.startsWith('!')) {
    const key = `channel_${message.channel.id}`;
    try {
      await message.channel.sendTyping?.().catch(() => {});
      const history = getHistory(key);
      addHistory(key, 'user', message.content);
      const reply = await ai.askWithHistory(history, message.content, THANGGLISH);
      addHistory(key, 'assistant', reply);
      const sent = await sendSplit(message.channel, reply);
      sent.forEach(scheduleDelete);
      scheduleDelete(message);
    } catch (err) {
      console.error('[AIChat] Gemini channel error:', err.message);
      await message.reply('Sorry machi, konjam technical issue — apram try pannu!').catch(() => {});
    }
    return true;
  }
  // @mention chat
  if (clientRef?.user && message.mentions.has(clientRef.user)) {
    const stripped = message.content.replace(new RegExp(`<@!?${clientRef.user.id}>`, 'g'), '').trim();
    if (!stripped) {
      await message.reply('Hey machi! 👋 Enna venum sollu — reminders, meetings, doubt clarifications, edhuvum kekkalam. Type `!help` for commands.').catch(() => {});
      return true;
    }
    const key = `mention_${message.channel.id}`;
    try {
      await message.channel.sendTyping?.().catch(() => {});
      const history = getHistory(key);
      addHistory(key, 'user', stripped);
      const reply = await ai.askWithHistory(history, stripped, THANGGLISH);
      addHistory(key, 'assistant', reply);
      await sendSplit(message.channel, reply);
    } catch (err) {
      console.error('[AIChat] Mention error:', err.message);
      await message.reply('Sorry da, konjam technical issue — apram try pannu!').catch(() => {});
    }
    return true;
  }
  return false;
}

function init(client) {
  clientRef = client;
  console.log(`[AIChat] ready (OpenRouter configured: ${ai.isConfigured()}, geminiChannel: ${config.geminiChannelId || 'unset'})`);
}

module.exports = { init, handleDM, handleGuildMessage, clearHistory, getHistory, _test: { splitText } };
