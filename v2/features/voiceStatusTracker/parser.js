// Status diffing: custom Discord emojis (<:name:id> / <a:name:id>) + Unicode
// Extended_Pictographic. Multiset diff so repeats are handled correctly.

function extractEmojis(text) {
  if (!text || typeof text !== 'string') return [];
  const found = [];
  // Custom emojis first (strip them out so their chars aren't double-counted).
  const stripped = text.replace(/<a?:[a-zA-Z0-9_]+:\d+>/g, (m) => { found.push(m); return ' '; });
  for (const m of stripped.matchAll(/\p{Extended_Pictographic}/gu)) found.push(m[0]);
  return found;
}

function diffStatus(oldText, newText) {
  const oldClean = oldText ? String(oldText).trim() : '';
  const newClean = newText ? String(newText).trim() : '';

  let action = 'unchanged';
  if (!oldClean && newClean) action = 'created';
  else if (oldClean && !newClean) action = 'cleared';
  else if (oldClean !== newClean) action = 'edited';

  const remaining = extractEmojis(oldClean);
  const emojiAdded = [];
  const emojiUnchanged = [];
  for (const em of extractEmojis(newClean)) {
    const idx = remaining.indexOf(em);
    if (idx === -1) emojiAdded.push(em);
    else { emojiUnchanged.push(em); remaining.splice(idx, 1); }
  }

  return { action, emojiAdded, emojiRemoved: remaining, emojiUnchanged };
}

module.exports = { diffStatus, extractEmojis };
