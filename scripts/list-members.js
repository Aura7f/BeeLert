const { Client, GatewayIntentBits } = require('discord.js');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const BOT_TOKEN = process.env.BOT_TOKEN;

if (!BOT_TOKEN) {
    console.error('❌ BOT_TOKEN is not set in .env file!');
    process.exit(1);
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
    ],
});

async function fetchAllMembers(guild) {
    return guild.members.fetch();
}

const AURA_7F_PROGRESS_CHANNEL_ID = process.env.COMMUNITY_PROGRESS_CHANNEL_ID || '1351223274750869554';
const BYTE_BASH_BLITZ_SERVER_ID = process.env.COMMUNITY_SERVER_ID || '1163002451746623528';

function findProgressForums(guild, channels) {
    const forums = [];
    if (guild.id !== BYTE_BASH_BLITZ_SERVER_ID) return forums;
    const channel = channels.get(AURA_7F_PROGRESS_CHANNEL_ID);
    if (channel && channel.type === 15) {
        forums.push(channel);
    }
    return forums;
}

async function fetchThreadsForForum(forum) {
    const threads = new Map();
    try {
        const active = await forum.threads.fetchActive();
        for (const thread of active.threads.values()) threads.set(thread.id, thread);
    } catch (error) {
        console.error(`   ⚠️ Error fetching active threads from ${forum.name}: ${error.message}`);
    }

    let before = null;
    for (let page = 0; page < 20; page++) {
        let archived;
        try {
            archived = await forum.threads.fetchArchived({ limit: 100, before });
        } catch (error) {
            break;
        }
        for (const thread of archived.threads.values()) threads.set(thread.id, thread);
        if (archived.threads.size < 100) break;
        before = archived.threads.lastKey();
        if (!before) break;
    }

    return threads;
}

async function getLastNonBotMessage(thread) {
    try {
        const messages = await thread.messages.fetch({ limit: 10 });
        const sorted = messages.sort((a, b) => b.createdTimestamp - a.createdTimestamp);
        for (const message of sorted.values()) {
            if (!message.author.bot) return message;
        }
    } catch (error) {
        // silent catch for thread fetch errors
    }
    return null;
}

function getISTDate(timestamp) {
    const istString = new Date(timestamp).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
    return new Date(istString);
}

function formatDate(timestamp) {
    const d = new Date(timestamp);
    return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

function daysSinceLastProgress(timestamp) {
    const nowIST = getISTDate(Date.now());
    const postIST = getISTDate(timestamp);
    nowIST.setHours(0, 0, 0, 0);
    postIST.setHours(0, 0, 0, 0);
    return Math.round((nowIST - postIST) / (1000 * 60 * 60 * 24));
}

function formatGap(days) {
    if (days === 0) return '✅ Posted today';
    if (days === 1) return '✅ Posted yesterday';
    return `⚠️ No progress for ${days} days`;
}

function formatSnippet(content) {
    if (!content) return '';
    return content.replace(/\s+/g, ' ').trim().slice(0, 120);
}

client.once('ready', async () => {
    console.log(`✅ Logged in as ${client.user.tag}\n`);
    console.log(`Servers (${client.guilds.cache.size}):`);
    console.log('==============================');

    let totalMembers = 0;

    for (const guildRef of client.guilds.cache.values()) {
        const guild = await client.guilds.fetch(guildRef.id);
        const channels = await guild.channels.fetch();
        const progressForums = findProgressForums(guild, channels);

        // Build ownerId -> { thread, lastMessage, forumName } map from all progress forums
        const progressByOwner = new Map();
        for (const forum of progressForums) {
            const threads = await fetchThreadsForForum(forum);
            console.log(`   🔍 Scanning forum "${forum.name}" (${threads.size} threads)...`);
            for (const thread of threads.values()) {
                if (!thread.ownerId) continue;
                const lastMessage = await getLastNonBotMessage(thread);
                if (!lastMessage) continue;
                const existing = progressByOwner.get(thread.ownerId);
                if (!existing || lastMessage.createdTimestamp > existing.lastMessage.createdTimestamp) {
                    progressByOwner.set(thread.ownerId, {
                        forumName: forum.name,
                        threadName: thread.name,
                        lastMessage,
                    });
                }
            }
        }

        const members = await fetchAllMembers(guild);

        console.log(`\n📌 ${guild.name} (${guild.id})`);
        console.log('   -----------------------------');

        const membersWithProgress = members.filter(m => progressByOwner.has(m.id));
        membersWithProgress.forEach(member => {
            const displayName = member.nickname || member.user.username;
            const progress = progressByOwner.get(member.id);
            const timestamp = progress.lastMessage.createdTimestamp;
            const date = formatDate(timestamp);
            const gap = daysSinceLastProgress(timestamp);
            const snippet = formatSnippet(progress.lastMessage.content);
            console.log(`   ${displayName} (@${member.user.username})`);
            console.log(`       ${formatGap(gap)} | Last progress: ${date} [${progress.forumName}]`);
            if (snippet) {
                console.log(`       📝 ${snippet}${snippet.length >= 120 ? '...' : ''}`);
            }
        });

        totalMembers += membersWithProgress.size;
    }

    console.log('\n==============================');
    console.log(`Total members in aura-7f-progress: ${totalMembers}`);
    process.exit(0);
});

client.on('error', error => {
    console.error('🔍 [CLIENT ERROR]', error.message);
    process.exit(1);
});

console.log('🔐 Connecting to Discord...');
client.login(BOT_TOKEN);
