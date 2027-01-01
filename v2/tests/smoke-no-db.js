// No-DB smoke test: all v2 features with mocked Discord objects.
// DB/OpenRouter/token are cleared BEFORE any v2 module loads, so this never
// touches the portal DB or Discord. Run: node tests/smoke-no-db.js (from v2/)
process.env.SUPABASE_URL = '';
process.env.SUPABASE_KEY = '';
process.env.NEXT_PUBLIC_SUPABASE_URL = '';
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = '';
process.env.OPENROUTER_API_KEY = '';
process.env.BOT_TOKEN = '';
process.env.COMMUNITY_SERVER_ID = 'g-community';
process.env.COMMUNITY_PROGRESS_CHANNEL_ID = 'prog-chan';
process.env.CLAN_SERVER_ID = 'g-clan';
process.env.CLAN_REMINDER_CHANNEL_ID = 'clan-remind';
process.env.TRACKED_MEMBERS = '["u1","u2"]';

const config = require('../config');
const { istDateString } = require('../lib/time');

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- mocks ----------
const sent = []; // {channelId, payload}
const dms = [];  // {userId, text}
let msgSeq = 0;
function mockChannel(id, extra = {}) {
  return {
    id, name: extra.name || id, guild: extra.guild || null,
    members: extra.members || new Map(),
    messages: extra.messages,
    send: async (payload) => { sent.push({ channelId: id, payload }); return { id: `m${++msgSeq}`, delete: async () => {} }; },
    delete: async () => {},
    ...extra.props,
  };
}
function mockMessage({ content, userId = 'u1', channel, guild = null, mentionsBot = false }) {
  const replies = [];
  return {
    content, channel, guild, replies,
    author: { id: userId, bot: false, username: 'tester' },
    mentions: { has: (u) => mentionsBot && u?.id === 'bot1' },
    reply: async (txt) => { replies.push(String(txt)); return { id: `m${++msgSeq}`, delete: async () => {} }; },
    delete: async () => {},
  };
}
const handlers = {};
const guildMock = {
  id: 'g1',
  scheduledEvents: {
    create: async (opts) => ({ id: 'ev-created-1', ...opts, delete: async () => {} }),
    fetch: async () => [],
  },
  members: { me: null },
};
const vcAura = mockChannel(config.voiceMonitor.clans[0].channelId, { name: 'AURA' });
const logDest = mockChannel(config.vcStatusTracker.logChannelId, {
  guild: { id: config.vcStatusTracker.logServerId, fetchAuditLogs: async () => ({ entries: new Map() }), members: { me: null } },
});
const auraStatusChannel = mockChannel(config.vcStatusTracker.channelIds[0], {
  guild: { id: config.vcStatusTracker.logServerId, fetchAuditLogs: async () => ({ entries: new Map() }), members: { me: null } },
});
const channelRegistry = new Map([
  ['prog-chan', mockChannel('prog-chan', { guild: { id: 'g-community' } })],
  ['clan-remind', mockChannel('clan-remind', { guild: { id: 'g-clan' } })],
  [config.scheduleMeetChannelId, (() => { const c = mockChannel(config.scheduleMeetChannelId); c.messages = { fetch: async () => [] }; return c; })()],
  [config.vcStatusTracker.channelIds[0], auraStatusChannel],
  [config.vcStatusTracker.logChannelId, logDest],
  [config.voiceMonitor.clans[0].channelId, vcAura],
]);
const mockClient = {
  user: { id: 'bot1', tag: 'BeeLert#0001' },
  guilds: { cache: new Map([['g1', guildMock]]) },
  channels: {
    fetch: async (id) => channelRegistry.get(String(id)) || mockChannel(String(id)),
    cache: new Map(),
  },
  users: {
    fetch: async (id) => ({
      id, username: `user${id}`,
      send: async (txt) => { dms.push({ userId: id, text: String(txt) }); return { id: 'dm1' }; },
    }),
    cache: new Map(),
  },
  ws: { on: (ev, fn) => { handlers[ev] = fn; } },
  on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
};

(async () => {
  console.log('== personal reminders (in-memory, DB off) ==');
  const personal = require('../features/personalReminders');
  await personal.init(mockClient);
  const dm = (content, userId = 'u1') => mockMessage({ content, userId, channel: mockChannel('dm') });
  let m = dm('!reminder'); check('!reminder consumed', await personal.handleDM(m) === true && m.replies[0].includes('What time'));
  m = dm('9 PM'); check('time step', await personal.handleDM(m) === true && m.replies[0].includes('custom message'));
  m = dm('skip'); check('skip -> saved 21:00', await personal.handleDM(m) === true && personal.getReminder('u1')?.time === '21:00');
  m = dm('remind me at 8:30 PM to study math', 'u2'); check('natural language 20:30', await personal.handleDM(m) === true && personal.getReminder('u2')?.time === '20:30', JSON.stringify(personal.getReminder('u2')));
  m = dm('!pause', 'u2'); await personal.handleDM(m); check('pause', personal.getReminder('u2')?.active === false);
  m = dm('!resume', 'u2'); await personal.handleDM(m); check('resume', personal.getReminder('u2')?.active === true);
  m = dm('!change time', 'u2'); await personal.handleDM(m);
  m = dm('7 AM', 'u2'); await personal.handleDM(m);
  m = dm('skip', 'u2'); await personal.handleDM(m); check('change time -> 07:00', personal.getReminder('u2')?.time === '07:00');
  m = dm('!stop', 'u2'); await personal.handleDM(m); check('stop removes', personal.getReminder('u2') === null);

  console.log('== AI chat (no API key) ==');
  const aiChat = require('../features/aiChat');
  aiChat.init(mockClient);
  check('splitText parts <=1900', aiChat._test.splitText('x '.repeat(1500)).every((s) => s.length <= 1900));
  m = dm('!clear'); check('!clear consumed', await aiChat.handleDM(m) === true && m.replies[0].includes('cleared'));
  m = dm('hello there'); await aiChat.handleDM(m); check('DM fallback reply without key', m.replies[0]?.includes('BeeLert') === true, m.replies[0]);
  const bare = mockMessage({ content: '<@bot1>', channel: mockChannel('gchan'), mentionsBot: true });
  await aiChat.handleGuildMessage(bare); check('bare mention intro', bare.replies[0]?.includes('Hey machi') === true, bare.replies[0]);

  console.log('== welcome ==');
  const welcome = require('../features/welcome');
  welcome.init(mockClient);
  let addedRole = null;
  const member = { id: 'new1', user: { bot: false }, roles: { add: async (id) => { addedRole = id; } } };
  const beforeWelcome = sent.length;
  for (const fn of handlers.guildMemberAdd || []) await fn(member);
  check('guest role NOT assigned (removed)', addedRole === null, String(addedRole));
  check('welcome message sent', sent.slice(beforeWelcome).some((s) => String(s.payload).includes("I'm BeeLert") && String(s.payload).includes('<@new1>')));

  console.log('== prefix commands ==');
  const commands = require('../features/commands');
  const wishesStub = { checkBirthdays: async () => { wishesStub.called = true; } };
  const meetingsStub = { deleteBotVoiceEvents: async () => 3 };
  const gmsg = (content, admin = false) => {
    const msg = mockMessage({ content, channel: mockChannel('gchan') });
    msg.member = { permissions: { has: () => admin } };
    msg.guild = guildMock;
    return msg;
  };
  let gm = gmsg('!help'); check('!help', await commands.handleGuildCommand(gm, { wishes: wishesStub, meetings: meetingsStub }) === true && gm.replies[0].includes('commands'));
  gm = gmsg('!status'); check('!status', await commands.handleGuildCommand(gm, { wishes: wishesStub, meetings: meetingsStub }) === true && gm.replies[0].includes('BeeLert status'));
  gm = gmsg('!checkbirthday'); await commands.handleGuildCommand(gm, { wishes: wishesStub, meetings: meetingsStub }); check('!checkbirthday delegates', wishesStub.called === true);
  gm = gmsg('!deleteevents', false); await commands.handleGuildCommand(gm, { wishes: wishesStub, meetings: meetingsStub }); check('!deleteevents non-admin denied', gm.replies[0].includes('Admins only'));
  gm = gmsg('!deleteevents', true); await commands.handleGuildCommand(gm, { wishes: wishesStub, meetings: meetingsStub }); check('!deleteevents admin count', gm.replies[0].includes('Deleted 3'));

  console.log('== meetings wizard ==');
  const meetings = require('../features/meetings');
  meetings.init(mockClient);
  check('parseDMY', meetings.parseDMY('25/12/2026')?.year === 2026);
  check('parseTimeOfDay', meetings.parseTimeOfDay('8:30 PM')?.hour === 20 && meetings.parseTimeOfDay('8:30 PM')?.minute === 30);
  check('resolveVoiceChannel 1 = Lounge', meetings.resolveVoiceChannel('1')?.id === config.meetingVoiceChannels[0].id);
  const schedChan = channelRegistry.get(config.scheduleMeetChannelId);
  const wmsg = (content, userId = 'wiz1') => mockMessage({ content, userId, channel: schedChan, guild: guildMock });
  check('wizard start (seed title)', await meetings.handleMessage(wmsg('Team Standup')) === true);
  await meetings.handleMessage(wmsg('tomorrow'));
  await meetings.handleMessage(wmsg('8 PM'));
  await meetings.handleMessage(wmsg('10 PM'));
  const beforeMeetings = meetings.getMeetings().length;
  await meetings.handleMessage(wmsg('1'));
  const all = meetings.getMeetings();
  check('wizard completes -> meeting created', all.length === beforeMeetings + 1 && all[all.length - 1].title === 'Team Standup', JSON.stringify(all.map((x) => x.title)));
  check('discord event created', all[all.length - 1].discordEventId === 'ev-created-1');
  const u2msg = wmsg('Nope', 'wiz2'); await meetings.handleMessage(u2msg);
  await meetings.handleMessage(wmsg('cancel', 'wiz2'));
  check('wizard cancel creates nothing', meetings.getMeetings().length === all.length);
  const evGuild = { id: 'g1', scheduledEvents: { fetch: async () => new Map([
    ['a', { id: 'a', creatorId: 'bot1', description: '', delete: async () => { evGuild.deleted = (evGuild.deleted || 0) + 1; } }],
    ['b', { id: 'b', creatorId: 'someone-else', description: 'other event', delete: async () => { evGuild.deleted += 10; } }],
  ]) } };
  const deleted = await meetings.deleteBotVoiceEvents(evGuild);
  check('deleteBotVoiceEvents only own (1)', deleted === 1, String(deleted));

  console.log('== wishes (no DB) ==');
  const wishes = require('../features/wishes');
  const wishChan = mockChannel('gchan');
  const wishBefore = sent.length;
  await wishes.checkBirthdays(mockClient, wishChan);
  check('checkBirthdays -> no birthdays stored', sent.slice(wishBefore).some((s) => String(s.payload).includes('No birthdays stored')));
  check('runBirthdayWishes no DB -> 0', await wishes.runBirthdayWishes(mockClient, wishChan) === 0);
  check('runFestivalWishes no DB -> 0', await wishes.runFestivalWishes(mockClient, wishChan) === 0);

  console.log('== progress reminder (env pair, no DB) ==');
  const progress = require('../features/progressReminder');
  await progress.init(mockClient);
  check('env pair loaded (2 tracked)', progress.getPairs().length === 1 && progress.getPairs()[0].trackedMembers.length === 2, JSON.stringify(progress.getPairs()));
  const progMsg = mockMessage({ content: 'worked on stuff today', userId: 'u1', channel: channelRegistry.get('prog-chan'), guild: { id: 'g-community' } });
  progMsg.author.username = 'useru1';
  for (const fn of handlers.messageCreate || []) await fn(progMsg);
  await sleep(30);
  const pStatus = await progress.getStatus(mockClient);
  check('u1 marked posted via tracker', pStatus?.[0]?.members?.find((x) => x.userId === 'u1')?.hasPosted === true, JSON.stringify(pStatus).slice(0, 300));
  const dmBefore = dms.length;
  const firstOk = await progress.runFirstReminderByIndex(mockClient, 0);
  check('first reminder DMs unposted u2', firstOk !== false && dms.slice(dmBefore).some((d) => d.userId === 'u2' && d.text.includes('prog-chan')), JSON.stringify(dms.slice(dmBefore)));
  check('getDatabaseLogs shape (no DB)', JSON.stringify(await progress.getDatabaseLogs()) === '{"reminderLogs":[],"progressUpdates":[]}');

  console.log('== voice monitor (local JSON) ==');
  const voiceMonitor = require('../features/voiceMonitor');
  await voiceMonitor.init(mockClient);
  const auraId = config.voiceMonitor.clans[0].channelId;
  const vstate = (channelId) => ({
    id: 'u9', channelId,
    member: { id: 'u9', user: { bot: false, username: 'nine' }, displayName: 'Nine' },
    guild: { id: 'g-clan' }, channel: { name: 'AURA' },
  });
  await voiceMonitor.handleVoiceStateUpdate(vstate(null), vstate(auraId));
  await sleep(20);
  await voiceMonitor.handleVoiceStateUpdate(vstate(auraId), vstate(null));
  const sessions = await voiceMonitor.getSessionsByDate(istDateString());
  check('voice session saved for u9', sessions.some((s) => String(s.userId) === 'u9'), JSON.stringify(sessions).slice(0, 300));

  console.log('== VC status tracker ==');
  const vcStatus = require('../features/voiceStatusTracker');
  check('parser created + emoji', vcStatus.parser.diffStatus('', 'party 🎉').action === 'created' && vcStatus.parser.diffStatus('', 'party 🎉').emojiAdded.includes('🎉'));
  check('parser cleared', vcStatus.parser.diffStatus('hello', '').action === 'cleared');
  check('parser edited', vcStatus.parser.diffStatus('a', 'b').action === 'edited');
  vcStatus.init(mockClient);
  const logBefore = sent.filter((s) => s.channelId === config.vcStatusTracker.logChannelId).length;
  handlers.VOICE_CHANNEL_STATUS_UPDATE({ channel_id: config.vcStatusTracker.channelIds[0], guild_id: config.vcStatusTracker.logServerId, status: 'party 🎉' });
  await sleep(80);
  const logAfter = sent.filter((s) => s.channelId === config.vcStatusTracker.logChannelId);
  check('status set -> log embed sent', logAfter.length === logBefore + 1 && String(JSON.stringify(logAfter[logAfter.length - 1].payload)).includes('Status Set'));
  handlers.VOICE_CHANNEL_STATUS_UPDATE({ channel_id: 'not-monitored', guild_id: 'x', status: 'hi' });
  await sleep(50);
  check('unmonitored channel ignored', sent.filter((s) => s.channelId === config.vcStatusTracker.logChannelId).length === logAfter.length);

  console.log('== startup announcement ==');
  const startup = require('../features/startup');
  const startupBefore = sent.length;
  check('startup message sent once', await startup.sendStartupMessage(mockClient) === true
    && sent.slice(startupBefore).some((s) => String(s.payload).includes('deployed & online')));
  check('startup message not duplicated', await startup.sendStartupMessage(mockClient) === false);

  console.log('== HTTP endpoints ==');
  const httpMod = require('../http');
  const botStatus = { isOnline: false, connectedAt: null, discordError: null };
  const app = httpMod.createApp({ botStatus, getClient: () => mockClient, progressReminder: progress, voiceMonitor });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.on('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  for (const [path, expect] of [['/ping', 200], ['/health', 200], ['/status', 200], ['/', 200], ['/terms', 200], ['/privacy', 200], ['/api/progress-reminder/status', 200], ['/api/progress-reminder/database-logs', 200]]) {
    const res = await fetch(base + path);
    check(`GET ${path} -> ${expect}`, res.status === expect, String(res.status));
    await res.text();
  }
  const trig = await fetch(base + '/api/progress-reminder/trigger', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pairIndex: 0, type: 'bogus' }) });
  check('POST trigger bogus -> 400', trig.status === 400);
  await trig.text();
  srv.close();

  console.log(`\nSMOKE RESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('SMOKE CRASH:', e); process.exit(1); });
