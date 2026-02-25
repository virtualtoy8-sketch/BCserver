/**
 * BC Community Chat — Backend Server v4.1
 *
 * What's new in v4.1:
 *   - admin_command handler: purge, unban, lookup_uuid, announce, slowmode, unmute
 *   - dm_tts relay: forwards TTS messages between DM call participants
 *   - All //slash commands from the client now fully supported server-side
 *
 * Setup:
 *   npm install express socket.io cors uuid bcryptjs
 *   node server_v4.js
 */

const express  = require('express');
const http     = require('http');
const { Server } = require('socket.io');
const cors     = require('cors');
const { v4: uuidv4 } = require('uuid');
const bcrypt   = require('bcryptjs');
const fs       = require('fs');
const path     = require('path');

// ─── CONFIG ────────────────────────────────────────────────────────────────
const PORT          = process.env.PORT || 3000;
const DATA_FILE     = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const SAVE_INTERVAL = 30 * 1000;       // auto-save every 30 seconds
const MAX_HISTORY   = 150;
const MAX_IMG_SIZE  = 15 * 1024 * 1024;
const MUTE_DURATION = 10 * 60 * 1000;

// ─── OWNER / DEVELOPER BOOTSTRAP ───────────────────────────────────────────
const OWNER_NAMES     = ['YourNameHere'];
const DEVELOPER_NAMES = [];

// ─── APP SETUP ─────────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 20e6,
});

app.use(cors());
app.use(express.json());

app.get('/', (req, res) => res.json({
  status: 'ok',
  name: 'BC Community Chat Server v4.0',
  onlineUsers: Object.keys(onlineSockets).length,
  registeredAccounts: Object.keys(accounts).length,
}));

// ─── PERSISTENCE ───────────────────────────────────────────────────────────

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const d = JSON.parse(raw);
    if (d.accounts)        Object.assign(accounts, d.accounts);
    if (d.channelHistory)  Object.assign(channelHistory, d.channelHistory);
    if (d.customChannels)  Object.assign(customChannels, d.customChannels);
    if (d.pinnedMessages)  Object.assign(pinnedMessages, d.pinnedMessages);
    if (d.threads)         Object.assign(threads, d.threads);
    if (d.dmHistory)       Object.assign(dmHistory, d.dmHistory);
    console.log(`[DATA] Loaded ${Object.keys(accounts).length} accounts from disk.`);
  } catch(e) {
    console.warn('[DATA] Could not load data.json:', e.message);
  }
}

function saveData() {
  try {
    const d = {
      accounts,
      channelHistory,
      customChannels,
      pinnedMessages,
      threads,
      dmHistory,
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2), 'utf8');
  } catch(e) {
    console.error('[DATA] Save failed:', e.message);
  }
}

// ─── IN-MEMORY STATE ───────────────────────────────────────────────────────

/** Registered accounts */
const accounts = {};

/** Online socket sessions */
const onlineSockets = {};

/** Channel text history */
const channelHistory = {
  general:    [],
  roleplay:   [],
  media:      [],
  'off-topic':[],
  'mod-log':  [],
};

/** Custom channels */
const customChannels = {};

/** Mutes */
const mutedUsers = {};

/** Reactions */
const msgReactions = {};

/** Pinned messages per channel */
const pinnedMessages = {};

/** Threads */
const threads = {};

/** DM history */
const dmHistory = {};

/** Slowmode: channelId -> seconds */
const slowmodeSettings = {};

/** Per-user last message timestamps for slowmode enforcement: userId:channel -> timestamp */
const lastMessageTime = {};

/** Friend relationships */
const friendships = {};

/** Pending friend requests */
const friendRequests = {};

/**
 * Voice channel membership (in-memory only — resets on restart is fine)
 * { voiceChannelId: Set(userId) }
 */
const voiceMembers = {};

/**
 * Pending DM calls
 * { callId: { callerId, calleeId, callerName, startedAt } }
 */
const pendingDmCalls = {};

// ─── HELPERS ───────────────────────────────────────────────────────────────
function dmKey(a, b) { return [a, b].sort().join(':'); }
function getAccount(username) { return accounts[username.toLowerCase()]; }
function getAccountById(id)   { return Object.values(accounts).find(a => a.id === id); }
function getSocketByUserId(id) {
  const entry = Object.values(onlineSockets).find(s => s.userId === id);
  if (!entry) return null;
  return io.sockets.sockets.get(entry.socketId);
}
function getOnlineUser(socketId) { return onlineSockets[socketId]; }
function isStaff(role)  { return ['owner','developer','admin','moderator'].includes(role); }
function isMuted(userId) {
  const until = mutedUsers[userId];
  if (!until) return false;
  if (Date.now() > until) { delete mutedUsers[userId]; return false; }
  return true;
}
function isBanned(userId) {
  const acct = getAccountById(userId);
  if (!acct || !acct.bannedUntil) return false;
  if (acct.bannedUntil === 'permanent') return true;
  if (Date.now() > acct.bannedUntil) { acct.bannedUntil = null; return false; }
  return true;
}
function sanitize(str, max = 2000) {
  if (typeof str !== 'string') return '';
  return str.slice(0, max).replace(/<script[^>]*>.*?<\/script>/gi, '');
}
function broadcastMembers() {
  const list = Object.values(onlineSockets).map(s => {
    const acct = getAccountById(s.userId);
    return { id: s.userId, name: s.nickname || s.username, username: s.username,
             role: s.role, color: s.color, tag: s.tag || acct?.tag || null, online: true };
  });
  io.emit('members', list);
}
function createSysMsg(text, channel) {
  return { id: uuidv4(), type: 'system', content: text, channel, timestamp: Date.now() };
}
function addToHistory(channel, msg) {
  if (!channelHistory[channel]) channelHistory[channel] = [];
  channelHistory[channel].push(msg);
  if (channelHistory[channel].length > MAX_HISTORY) channelHistory[channel].shift();
}
function broadcastToStaff(event, data) {
  Object.values(onlineSockets).forEach(s => {
    if (isStaff(s.role)) io.sockets.sockets.get(s.socketId)?.emit(event, data);
  });
}
function roleOrder(role) {
  return { owner:0, developer:1, admin:2, moderator:3, member:4 }[role] ?? 4;
}

/** Broadcast the current member list of a voice channel to everyone */
function broadcastVoiceMembers(channelId) {
  const memberIds = [...(voiceMembers[channelId] || [])];
  const memberInfo = memberIds.map(uid => {
    const s = Object.values(onlineSockets).find(s => s.userId === uid);
    return s ? { id: uid, name: s.nickname || s.username, color: s.color } : null;
  }).filter(Boolean);
  io.emit('voice_members_update', { channelId, members: memberInfo });
}

// ─── LOAD DATA ON STARTUP ──────────────────────────────────────────────────
loadData();

// Auto-save every 30 seconds
setInterval(saveData, SAVE_INTERVAL);

// Save on clean exit
process.on('SIGINT',  () => { saveData(); console.log('\n[DATA] Saved. Goodbye.'); process.exit(0); });
process.on('SIGTERM', () => { saveData(); process.exit(0); });

// ─── SOCKET ────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[+] ${socket.id}`);

  // ── REGISTER ─────────────────────────────────────────────────────────────
  socket.on('register', ({ username, password, color }) => {
    username = sanitize(username, 24).trim();
    if (!username || username.length < 2) return socket.emit('auth_error', { message: 'Username must be 2–24 characters.' });
    if (!/^[a-zA-Z0-9_\-. ]+$/.test(username)) return socket.emit('auth_error', { message: 'Username: letters, numbers, spaces, _ - . only.' });
    if (!password || password.length < 6) return socket.emit('auth_error', { message: 'Password must be at least 6 characters.' });
    if (getAccount(username)) return socket.emit('auth_error', { message: 'Username already taken.' });

    const id   = uuidv4();
    const hash = bcrypt.hashSync(password, 10);
    let role   = 'member';
    if (OWNER_NAMES.includes(username))     role = 'owner';
    if (DEVELOPER_NAMES.includes(username)) role = 'developer';

    accounts[username.toLowerCase()] = {
      id, username,
      passwordHash: hash,
      color: /^#[0-9A-Fa-f]{6}$/.test(color) ? color : '#c084fc',
      role, tag: null,
      createdAt: Date.now(),
      nicknameAllowed: true,
      bannedUntil: null,
      friendIds: [],
      gifFavorites: [],
    };

    saveData(); // persist immediately on new account
    socket.emit('auth_ok', { message: `Account "${username}" created! You can now log in.` });
    console.log(`[REGISTER] ${username} (${role})`);
  });

  // ── LOGIN ─────────────────────────────────────────────────────────────────
  socket.on('login', ({ username, password }) => {
    const acct = getAccount(username);
    if (!acct) return socket.emit('auth_error', { message: 'Account not found.' });
    if (!bcrypt.compareSync(password, acct.passwordHash)) return socket.emit('auth_error', { message: 'Wrong password.' });
    if (isBanned(acct.id)) {
      const until = acct.bannedUntil === 'permanent' ? 'permanently' : `until ${new Date(acct.bannedUntil).toLocaleString()}`;
      return socket.emit('auth_error', { message: `You are banned ${until}.` });
    }

    // Kick old session if double-login
    const oldSock = getSocketByUserId(acct.id);
    if (oldSock) { oldSock.emit('kicked', { reason: 'Logged in elsewhere.' }); oldSock.disconnect(); }

    onlineSockets[socket.id] = {
      socketId: socket.id, userId: acct.id, username: acct.username,
      nickname: null, role: acct.role, color: acct.color, tag: acct.tag,
    };

    socket.join('global');

    const friendList = (acct.friendIds || []).map(fid => {
      const fa = getAccountById(fid);
      if (!fa) return null;
      const onl = Object.values(onlineSockets).find(s => s.userId === fid);
      return { id: fid, username: fa.username, color: fa.color, role: fa.role, online: !!onl };
    }).filter(Boolean);

    const pendingIn = [...(friendRequests[acct.id] || [])].map(fid => {
      const fa = getAccountById(fid);
      return fa ? { id: fid, username: fa.username } : null;
    }).filter(Boolean);

    // Build current voice members snapshot
    const voiceSnapshot = {};
    Object.entries(voiceMembers).forEach(([chId, set]) => {
      voiceSnapshot[chId] = [...set].map(uid => {
        const s = Object.values(onlineSockets).find(s => s.userId === uid);
        return s ? { id: uid, name: s.nickname || s.username, color: s.color } : null;
      }).filter(Boolean);
    });

    socket.emit('welcome', {
      user: { id: acct.id, username: acct.username, role: acct.role, color: acct.color, tag: acct.tag, nicknameAllowed: acct.nicknameAllowed },
      history:        channelHistory,
      customChannels: Object.values(customChannels),
      pinnedMessages,
      threads:        Object.values(threads),
      members:        Object.values(onlineSockets).map(s => ({ id: s.userId, name: s.nickname || s.username, username: s.username, role: s.role, color: s.color, tag: s.tag })),
      friends:        friendList,
      friendRequests: pendingIn,
      voiceSnapshot,
      slowmodeSettings,
      gifFavorites:   acct.gifFavorites || [],
    });

    const sysMsg = createSysMsg(`${acct.username} joined the chat`, 'general');
    addToHistory('general', sysMsg);
    io.emit('message', sysMsg);

    const modMsg = createSysMsg(`[LOGIN] ${acct.username} (${acct.role})  socket:${socket.id.slice(0,8)}`, 'mod-log');
    addToHistory('mod-log', modMsg);
    broadcastToStaff('message', modMsg);

    broadcastMembers();
    console.log(`[LOGIN] ${acct.username} (${acct.role})`);
  });

  // ── SET NICKNAME ──────────────────────────────────────────────────────────
  socket.on('set_nickname', ({ nickname }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const acct = getAccountById(sess.userId);
    if (!acct) return;
    if (!acct.nicknameAllowed && !isStaff(sess.role))
      return socket.emit('system', { text: 'Nicknames are disabled on this server.', channel: 'general' });
    const nick = sanitize(nickname, 32).trim();
    sess.nickname = nick || null;
    broadcastMembers();
    socket.emit('system', { text: nick ? `Nickname set to "${nick}"` : 'Nickname cleared.', channel: 'general' });
  });

  // ── MESSAGE ───────────────────────────────────────────────────────────────
  socket.on('message', (data) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    if (isMuted(sess.userId)) return socket.emit('system', { text: 'You are muted.', channel: data.channel || 'general' });

    // Slowmode check (staff are exempt)
    const msgChannel = data.dmTo ? null : sanitize(data.channel || 'general', 32);
    if (msgChannel && !isStaff(sess.role)) {
      const slowSecs = slowmodeSettings[msgChannel] || 0;
      if (slowSecs > 0) {
        const key = `${sess.userId}:${msgChannel}`;
        const last = lastMessageTime[key] || 0;
        const elapsed = (Date.now() - last) / 1000;
        if (elapsed < slowSecs) {
          const wait = Math.ceil(slowSecs - elapsed);
          return socket.emit('system', { text: `Slowmode: please wait ${wait} more second${wait !== 1 ? 's' : ''}.`, channel: msgChannel });
        }
        lastMessageTime[key] = Date.now();
      }
    }

    const msg = {
      id:        uuidv4(),
      author:    { id: sess.userId, name: sess.nickname || sess.username, username: sess.username, role: sess.role, color: sess.color, tag: sess.tag },
      content:   sanitize(data.content || ''),
      channel:   data.dmTo ? null : sanitize(data.channel || 'general', 32),
      dmTo:      data.dmTo || null,
      threadId:  data.threadId || null,
      timestamp: Date.now(),
      reactions: {},
      mentions:  [],
    };

    if (data.replyTo?.id) {
      msg.replyTo = {
        id:         sanitize(data.replyTo.id, 64),
        authorName: sanitize(data.replyTo.authorName || '', 32),
        content:    sanitize(data.replyTo.content || '', 120),
      };
    }

    if (data.image) {
      if (typeof data.image === 'string' && data.image.startsWith('data:image') && data.image.length < MAX_IMG_SIZE * 1.37)
        msg.image = data.image;
      else return socket.emit('system', { text: 'Image too large or invalid (max 15 MB).', channel: msg.channel });
    }
    if (data.gif) msg.gif = sanitize(data.gif, 500);

    // Parse @mentions
    const mentionMatches = msg.content.matchAll(/@([a-zA-Z0-9_\-. ]{2,32})/g);
    for (const m of mentionMatches) {
      const target = Object.values(onlineSockets).find(s => (s.nickname || s.username).toLowerCase() === m[1].toLowerCase());
      if (target) msg.mentions.push(target.userId);
    }

    // DM routing
    if (msg.dmTo) {
      const targetAcct = getAccountById(msg.dmTo);
      if (!targetAcct) return socket.emit('system', { text: 'User not found.', channel: 'general' });
      const key = dmKey(sess.userId, msg.dmTo);
      if (!dmHistory[key]) dmHistory[key] = [];
      dmHistory[key].push(msg);
      if (dmHistory[key].length > MAX_HISTORY) dmHistory[key].shift();
      getSocketByUserId(msg.dmTo)?.emit('message', msg);
      socket.emit('message', msg);
      saveData();
      return;
    }

    // Thread message
    if (msg.threadId) {
      const thread = threads[msg.threadId];
      if (!thread) return socket.emit('system', { text: 'Thread not found.', channel: 'general' });
      thread.messages.push(msg);
      io.emit('thread_message', { threadId: msg.threadId, msg });
      msg.mentions.forEach(uid => getSocketByUserId(uid)?.emit('mention', { msg, channel: thread.channelId }));
      saveData();
      return;
    }

    // Channel message
    if (!(msg.channel in channelHistory) && !customChannels[msg.channel]) return;
    addToHistory(msg.channel, msg);
    io.emit('message', msg);
    msg.mentions.forEach(uid => getSocketByUserId(uid)?.emit('mention', { msg, channel: msg.channel }));
    saveData();
  });

  // ── DELETE / EDIT MESSAGE ─────────────────────────────────────────────────
  socket.on('delete_message', ({ msgId, channel }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const history = channelHistory[channel];
    if (!history) return;
    const idx = history.findIndex(m => m.id === msgId);
    if (idx === -1) return;
    const msg = history[idx];
    if (msg.author?.id !== sess.userId && !isStaff(sess.role)) return;
    history.splice(idx, 1);
    io.emit('message_deleted', { msgId, channel });
    if (isStaff(sess.role) && msg.author?.id !== sess.userId) {
      const log = createSysMsg(`[DELETE] ${sess.username} deleted msg by ${msg.author?.name} in #${channel}`, 'mod-log');
      addToHistory('mod-log', log);
      broadcastToStaff('message', log);
    }
    saveData();
  });

  socket.on('edit_message', ({ msgId, channel, newContent }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const history = channelHistory[channel];
    if (!history) return;
    const msg = history.find(m => m.id === msgId);
    if (!msg || msg.author?.id !== sess.userId) return;
    msg.content  = sanitize(newContent, 2000);
    msg.edited   = true;
    msg.editedAt = Date.now();
    io.emit('message_edited', { msgId, channel, newContent: msg.content, editedAt: msg.editedAt });
    saveData();
  });

  // ── PINS ─────────────────────────────────────────────────────────────────
  socket.on('pin_message', ({ msgId, channel, unpin }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess || !isStaff(sess.role)) return socket.emit('system', { text: 'Only staff can pin messages.', channel });
    if (!pinnedMessages[channel]) pinnedMessages[channel] = [];
    if (unpin) {
      pinnedMessages[channel] = pinnedMessages[channel].filter(m => m.id !== msgId);
      io.emit('pins_update', { channel, pins: pinnedMessages[channel] });
      saveData();
      return;
    }
    if (pinnedMessages[channel].length >= 10) return socket.emit('system', { text: 'Max 10 pins per channel.', channel });
    const msg = channelHistory[channel]?.find(m => m.id === msgId);
    if (!msg) return;
    if (!pinnedMessages[channel].find(m => m.id === msgId)) pinnedMessages[channel].push(msg);
    io.emit('pins_update', { channel, pins: pinnedMessages[channel] });
    broadcastToStaff('message', createSysMsg(`[PIN] ${sess.username} pinned a message in #${channel}`, 'mod-log'));
    saveData();
  });

  // ── THREADS ───────────────────────────────────────────────────────────────
  socket.on('create_thread', ({ parentMsgId, channelId, title }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const threadId = uuidv4();
    const thread = { id: threadId, parentMsgId, channelId, title: sanitize(title || 'Thread', 80), createdBy: sess.userId, createdAt: Date.now(), messages: [] };
    threads[threadId] = thread;
    io.emit('thread_created', thread);
    saveData();
  });

  socket.on('get_thread', ({ threadId }) => {
    const thread = threads[threadId];
    if (thread) socket.emit('thread_data', thread);
  });

  // ── CHANNELS ─────────────────────────────────────────────────────────────
  socket.on('create_channel', ({ name, icon, desc }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess || !isStaff(sess.role)) return socket.emit('system', { text: 'Only staff can create channels.', channel: 'general' });
    name = sanitize(name, 32).toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
    if (!name || name.length < 2) return socket.emit('system', { text: 'Invalid channel name.', channel: 'general' });
    if (channelHistory[name] || customChannels[name]) return socket.emit('system', { text: 'Channel already exists.', channel: 'general' });
    customChannels[name] = { id: name, name, icon: icon || '💬', desc: desc || '', createdAt: Date.now() };
    channelHistory[name] = [];
    io.emit('channel_created', customChannels[name]);
    saveData();
  });

  socket.on('delete_channel', ({ channelId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess || !isStaff(sess.role)) return;
    if (!customChannels[channelId]) return socket.emit('system', { text: 'Cannot delete default channels.', channel: 'general' });
    delete customChannels[channelId];
    delete channelHistory[channelId];
    io.emit('channel_deleted', { channelId });
    saveData();
  });

  socket.on('rename_channel', ({ channelId, newName, newIcon }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess || !isStaff(sess.role)) return;
    if (!customChannels[channelId]) return;
    if (newName) customChannels[channelId].name = sanitize(newName, 32);
    if (newIcon) customChannels[channelId].icon = sanitize(newIcon, 8);
    io.emit('channel_updated', customChannels[channelId]);
    saveData();
  });

  // ── REACTIONS ─────────────────────────────────────────────────────────────
  socket.on('toggle_reaction', ({ msgId, emoji, channel }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess || !msgId || !emoji || emoji.length > 8) return;
    if (!msgReactions[msgId]) msgReactions[msgId] = {};
    if (!msgReactions[msgId][emoji]) msgReactions[msgId][emoji] = [];
    const arr = msgReactions[msgId][emoji];
    const idx = arr.indexOf(sess.userId);
    if (idx > -1) { arr.splice(idx, 1); if (!arr.length) delete msgReactions[msgId][emoji]; }
    else arr.push(sess.userId);
    const history = channelHistory[channel];
    if (history) { const m = history.find(m => m.id === msgId); if (m) m.reactions = { ...msgReactions[msgId] }; }
    io.emit('reaction_update', { msgId, reactions: msgReactions[msgId] || {} });
  });

  // ── FRIEND SYSTEM ─────────────────────────────────────────────────────────
  socket.on('friend_request', ({ toUserId }) => {
    const sess    = getOnlineUser(socket.id);
    if (!sess || sess.userId === toUserId) return;
    const fromAcct = getAccountById(sess.userId);
    const toAcct   = getAccountById(toUserId);
    if (!fromAcct || !toAcct) return;
    if ((fromAcct.friendIds || []).includes(toUserId)) return socket.emit('system', { text: 'Already friends.', channel: 'general' });
    if (!friendRequests[toUserId]) friendRequests[toUserId] = new Set();
    friendRequests[toUserId].add(sess.userId);
    getSocketByUserId(toUserId)?.emit('friend_request_in', { fromId: sess.userId, fromUsername: sess.username, fromColor: sess.color });
    socket.emit('system', { text: `Friend request sent to ${toAcct.username}.`, channel: 'general' });
  });

  socket.on('friend_respond', ({ fromUserId, accept }) => {
    const sess     = getOnlineUser(socket.id);
    if (!sess) return;
    const myAcct   = getAccountById(sess.userId);
    const fromAcct = getAccountById(fromUserId);
    if (!myAcct || !fromAcct) return;
    friendRequests[sess.userId]?.delete(fromUserId);
    if (accept) {
      if (!myAcct.friendIds)   myAcct.friendIds   = [];
      if (!fromAcct.friendIds) fromAcct.friendIds = [];
      if (!myAcct.friendIds.includes(fromUserId))   myAcct.friendIds.push(fromUserId);
      if (!fromAcct.friendIds.includes(sess.userId)) fromAcct.friendIds.push(sess.userId);
      if (!friendships[sess.userId])  friendships[sess.userId]  = new Set();
      if (!friendships[fromUserId])   friendships[fromUserId]   = new Set();
      friendships[sess.userId].add(fromUserId);
      friendships[fromUserId].add(sess.userId);
      socket.emit('friend_added', { id: fromUserId, username: fromAcct.username, color: fromAcct.color, role: fromAcct.role });
      getSocketByUserId(fromUserId)?.emit('friend_added', { id: sess.userId, username: sess.username, color: sess.color, role: sess.role });
      saveData();
    } else {
      getSocketByUserId(fromUserId)?.emit('system', { text: `${sess.username} declined your friend request.`, channel: 'general' });
    }
  });

  socket.on('friend_remove', ({ friendId }) => {
    const sess        = getOnlineUser(socket.id);
    if (!sess) return;
    const myAcct      = getAccountById(sess.userId);
    const friendAcct  = getAccountById(friendId);
    if (!myAcct) return;
    myAcct.friendIds     = (myAcct.friendIds || []).filter(id => id !== friendId);
    if (friendAcct) friendAcct.friendIds = (friendAcct.friendIds || []).filter(id => id !== sess.userId);
    friendships[sess.userId]?.delete(friendId);
    friendships[friendId]?.delete(sess.userId);
    socket.emit('friend_removed', { friendId });
    getSocketByUserId(friendId)?.emit('friend_removed', { friendId: sess.userId });
    saveData();
  });

  socket.on('get_dm_history', ({ withUserId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    socket.emit('dm_history', { withUserId, messages: dmHistory[dmKey(sess.userId, withUserId)] || [] });
  });

  // ── VOICE CHANNELS ────────────────────────────────────────────────────────
  // Anyone can join. When they join they get a list of who's already there,
  // and connect via WebRTC to each of them (audio only by default).
  socket.on('voice_join', ({ channelId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;

    // Leave any previous voice channel first
    if (socket._voiceChannel && socket._voiceChannel !== channelId) {
      const prev = socket._voiceChannel;
      if (voiceMembers[prev]) {
        voiceMembers[prev].delete(sess.userId);
        if (voiceMembers[prev].size === 0) delete voiceMembers[prev];
      }
      // Tell peers in old channel this user left
      socket.to(`voice:${prev}`).emit('voice_peer_left', { userId: sess.userId });
      socket.leave(`voice:${prev}`);
      broadcastVoiceMembers(prev);
    }

    // Join the new voice room
    if (!voiceMembers[channelId]) voiceMembers[channelId] = new Set();
    const existingPeers = [...voiceMembers[channelId]]; // who was already there
    voiceMembers[channelId].add(sess.userId);
    socket._voiceChannel = channelId;
    socket.join(`voice:${channelId}`);

    // Tell the joiner who's already in the channel so they can initiate offers
    socket.emit('voice_joined', {
      channelId,
      peers: existingPeers.map(uid => {
        const s = Object.values(onlineSockets).find(s => s.userId === uid);
        return s ? { id: uid, name: s.nickname || s.username, color: s.color } : null;
      }).filter(Boolean),
    });

    // Tell everyone already in the channel that a new peer joined
    socket.to(`voice:${channelId}`).emit('voice_peer_joined', {
      userId:   sess.userId,
      name:     sess.nickname || sess.username,
      color:    sess.color,
    });

    broadcastVoiceMembers(channelId);
    console.log(`[VOICE] ${sess.username} joined ${channelId}`);
  });

  socket.on('voice_leave', ({ channelId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const ch = channelId || socket._voiceChannel;
    if (!ch) return;
    if (voiceMembers[ch]) {
      voiceMembers[ch].delete(sess.userId);
      if (voiceMembers[ch].size === 0) delete voiceMembers[ch];
    }
    socket.to(`voice:${ch}`).emit('voice_peer_left', { userId: sess.userId });
    socket.leave(`voice:${ch}`);
    socket._voiceChannel = null;
    broadcastVoiceMembers(ch);
    console.log(`[VOICE] ${sess.username} left ${ch}`);
  });

  // WebRTC for voice channels — relay between two users in the same voice room
  ['voice_offer','voice_answer','voice_ice'].forEach(evt => {
    socket.on(evt, ({ to, ...payload }) => {
      const sender = getOnlineUser(socket.id);
      if (!sender) return;
      const ts = getSocketByUserId(to);
      ts?.emit(evt, { from: sender.userId, ...payload });
    });
  });

  // ── DM CALLS (1-on-1 video/audio call, separate from voice channels) ──────
  socket.on('dm_call_offer', ({ calleeId, toUserId }) => {
    // Support both field names for robustness
    const targetId = calleeId || toUserId;
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const toSocket = getSocketByUserId(targetId);
    if (!toSocket) return socket.emit('dm_call_error', { message: 'User is not online.' });

    const callId = uuidv4();
    pendingDmCalls[callId] = { callerId: sess.userId, calleeId: targetId, callerName: sess.nickname || sess.username, startedAt: Date.now() };
    socket._pendingDmCallId = callId;

    toSocket.emit('dm_call_incoming', {
      callId,
      callerId:    sess.userId,
      callerName:  sess.nickname || sess.username,
      callerColor: sess.color,
    });

    // Auto-expire after 45 seconds if not answered
    setTimeout(() => {
      if (pendingDmCalls[callId]) {
        delete pendingDmCalls[callId];
        socket.emit('dm_call_error', { message: 'No answer.' });
        toSocket.emit('dm_call_cancelled', { callId });
      }
    }, 45000);

    console.log(`[DM CALL] ${sess.username} → ${getAccountById(targetId)?.username}`);
  });

  socket.on('dm_call_accept', ({ callId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const call = pendingDmCalls[callId];
    if (!call || call.calleeId !== sess.userId) return;
    delete pendingDmCalls[callId];

    const callerSocket = getSocketByUserId(call.callerId);
    if (!callerSocket) return socket.emit('dm_call_error', { message: 'Caller disconnected.' });

    // Tell both sides to set up their WebRTC peer connection
    socket.emit('dm_call_start', { callId, peerId: call.callerId, peerName: call.callerName, initiator: false });
    callerSocket.emit('dm_call_start', {
      callId, peerId: sess.userId,
      peerName: sess.nickname || sess.username,
      initiator: true,  // caller sends the first offer
    });
  });

  socket.on('dm_call_decline', ({ callId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const call = pendingDmCalls[callId];
    if (!call) return;
    delete pendingDmCalls[callId];
    getSocketByUserId(call.callerId)?.emit('dm_call_declined', { callId, byName: sess.nickname || sess.username });
  });

  socket.on('dm_call_cancel', ({ callId }) => {
    const call = pendingDmCalls[callId];
    if (!call) return;
    delete pendingDmCalls[callId];
    getSocketByUserId(call.calleeId)?.emit('dm_call_cancelled', { callId });
  });

  socket.on('dm_call_end', ({ peerId }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    getSocketByUserId(peerId)?.emit('dm_call_ended', { byUserId: sess.userId });
  });

  // WebRTC relay for DM calls
  ['dm_webrtc_offer','dm_webrtc_answer','dm_webrtc_ice'].forEach(evt => {
    socket.on(evt, ({ to, ...payload }) => {
      const sender = getOnlineUser(socket.id);
      if (!sender) return;
      const ts = getSocketByUserId(to);
      ts?.emit(evt, { from: sender.userId, ...payload });
    });
  });

  // Screen share
  socket.on('screen_share_start', ({ channel }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    socket.to('global').emit('screen_share_started', { userId: sess.userId, username: sess.username, channel });
  });
  socket.on('screen_share_stop', () => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    socket.to('global').emit('screen_share_stopped', { userId: sess.userId });
  });

  // ── MODERATION ────────────────────────────────────────────────────────────
  socket.on('mod_action', ({ action, targetId, role, duration, reason, tag }) => {
    const actor = getOnlineUser(socket.id);
    if (!actor || !isStaff(actor.role)) return;
    const targetAcct = getAccountById(targetId);

    let logText = '';

    // ── Unban is exempt from role-order guard (target is offline/banned) ──
    if (action === 'unban') {
      const unbanAcct = getAccountById(targetId);
      if (!unbanAcct) return socket.emit('system', { text: `No account found with that ID.`, channel: 'general' });
      if (!unbanAcct.bannedUntil) return socket.emit('system', { text: `${unbanAcct.username} is not currently banned.`, channel: 'general' });
      unbanAcct.bannedUntil = null;
      const logMsg = `[UNBAN] ${actor.username} unbanned ${unbanAcct.username}`;
      const log = createSysMsg(logMsg, 'mod-log');
      addToHistory('mod-log', log);
      broadcastToStaff('message', log);
      console.log(logMsg);
      socket.emit('system', { text: `✅ Unbanned ${unbanAcct.username}.`, channel: 'general' });
      saveData();
      broadcastMembers();
      return;
    }

    // Role-order guard for all other actions
    if (targetAcct && !['owner','developer'].includes(actor.role)) {
      if (roleOrder(targetAcct.role) <= roleOrder(actor.role))
        return socket.emit('system', { text: `You can't moderate someone with equal or higher role.`, channel: 'general' });
    }

    switch (action) {
      case 'kick': {
        const ts = getSocketByUserId(targetId);
        ts?.emit('system', { text: `You have been kicked by ${actor.username}. Reason: ${reason||'none'}`, channel: 'general' });
        setTimeout(() => ts?.disconnect(), 500);
        logText = `[KICK] ${actor.username} kicked ${targetAcct?.username||targetId}. Reason: ${reason||'none'}`;
        break;
      }
      case 'ban': {
        if (!targetAcct) return;
        const dur = duration || 'permanent';
        targetAcct.bannedUntil = dur === 'permanent' ? 'permanent' : Date.now() + dur;
        const ts = getSocketByUserId(targetId);
        ts?.emit('user_banned', { reason: reason || 'Banned.' });
        setTimeout(() => ts?.disconnect(), 500);
        logText = `[BAN] ${actor.username} banned ${targetAcct.username} (${dur === 'permanent' ? 'permanent' : Math.round(dur/60000)+'min'}). Reason: ${reason||'none'}`;
        saveData(); break;
      }
      case 'mute': {
        const dur = duration || MUTE_DURATION;
        mutedUsers[targetId] = Date.now() + dur;
        getSocketByUserId(targetId)?.emit('system', { text: `You have been muted for ${Math.round(dur/60000)} minutes by ${actor.username}. Reason: ${reason||'none'}`, channel: 'general' });
        logText = `[MUTE] ${actor.username} muted ${targetAcct?.username||targetId} for ${Math.round(dur/60000)}min. Reason: ${reason||'none'}`;
        break;
      }
      case 'unmute': {
        delete mutedUsers[targetId];
        getSocketByUserId(targetId)?.emit('system', { text: `You have been unmuted by ${actor.username}.`, channel: 'general' });
        logText = `[UNMUTE] ${actor.username} unmuted ${targetAcct?.username||targetId}`;
        break;
      }
      case 'set_role': {
        if (!targetAcct) return;
        if (role === 'owner' && actor.role !== 'owner') return socket.emit('system', { text: 'Only owners can assign owner role.', channel: 'general' });
        targetAcct.role = role;
        const ts = getSocketByUserId(targetId);
        if (ts) { onlineSockets[ts.id] && (onlineSockets[ts.id].role = role); ts.emit('user_role_update', { userId: targetId, role }); }
        io.emit('user_role_update', { userId: targetId, role });
        logText = `[ROLE] ${actor.username} set ${targetAcct.username}'s role to ${role}`;
        saveData(); break;
      }
      case 'set_tag': {
        if (!targetAcct) return;
        const cleanTag = sanitize(tag || '', 32).trim();
        targetAcct.tag = cleanTag || null;
        const ts = getSocketByUserId(targetId);
        if (ts && onlineSockets[ts.id]) onlineSockets[ts.id].tag = cleanTag || null;
        io.emit('user_tag_update', { userId: targetId, tag: cleanTag || null });
        logText = `[TAG] ${actor.username} set tag "${cleanTag||'(removed)'}" on ${targetAcct.username}`;
        saveData(); break;
      }
      case 'disable_nickname': {
        if (!targetAcct) return;
        targetAcct.nicknameAllowed = false;
        getSocketByUserId(targetId)?.emit('nickname_disabled', {});
        logText = `[NICK] ${actor.username} disabled nickname for ${targetAcct.username}`;
        saveData(); break;
      }
      case 'enable_nickname': {
        if (!targetAcct) return;
        targetAcct.nicknameAllowed = true;
        getSocketByUserId(targetId)?.emit('nickname_enabled', {});
        logText = `[NICK] ${actor.username} enabled nickname for ${targetAcct.username}`;
        saveData(); break;
      }
    }
    if (logText) { const log = createSysMsg(logText, 'mod-log'); addToHistory('mod-log', log); broadcastToStaff('message', log); console.log(logText); }
    broadcastMembers();
  });

  // ── ADMIN COMMANDS (from //slash commands in client) ─────────────────────
  socket.on('admin_command', ({ action, targetId, username, channel, count, message, seconds, annTitle, annIcon, annStyle }) => {
    const actor = getOnlineUser(socket.id);
    if (!actor || !isStaff(actor.role)) return socket.emit('admin_result', { error: 'Permission denied.' });

    switch (action) {

      case 'unban': {
        // targetId is a UUID
        const targetAcct = getAccountById(targetId);
        if (!targetAcct) return socket.emit('admin_result', { error: `No account found with UUID: ${targetId}` });
        if (!targetAcct.bannedUntil) return socket.emit('admin_result', { message: `${targetAcct.username} is not banned.` });
        targetAcct.bannedUntil = null;
        saveData();
        const logText = `[UNBAN] ${actor.username} unbanned ${targetAcct.username} (${targetId})`;
        const log = createSysMsg(logText, 'mod-log');
        addToHistory('mod-log', log);
        broadcastToStaff('message', log);
        console.log(logText);
        socket.emit('admin_result', { action: 'unban', message: `✅ Unbanned ${targetAcct.username}.` });
        break;
      }

      case 'unmute': {
        const targetAcct = getAccountById(targetId);
        delete mutedUsers[targetId];
        getSocketByUserId(targetId)?.emit('system', { text: `You have been unmuted by ${actor.username}.`, channel: 'general' });
        const logText = `[UNMUTE] ${actor.username} unmuted ${targetAcct?.username || targetId}`;
        const log = createSysMsg(logText, 'mod-log');
        addToHistory('mod-log', log);
        broadcastToStaff('message', log);
        console.log(logText);
        socket.emit('admin_result', { action: 'unmute', message: `🔊 Unmuted ${targetAcct?.username || targetId}.` });
        break;
      }

      case 'lookup_uuid': {
        // Find by username
        const name = (username || '').toLowerCase();
        const found = Object.values(accounts).find(a => a.username.toLowerCase() === name);
        if (!found) return socket.emit('admin_result', { action: 'lookup_uuid', username, uuid: null });
        socket.emit('admin_result', { action: 'lookup_uuid', username: found.username, uuid: found.id });
        break;
      }

      case 'purge': {
        const ch = channel || 'general';
        const n  = Math.min(Math.max(parseInt(count) || 10, 1), 1000);
        const history = channelHistory[ch] || customChannels[ch] && channelHistory[ch];
        if (!channelHistory[ch]) return socket.emit('admin_result', { error: `Channel #${ch} not found.` });
        const removed = channelHistory[ch].splice(-n);
        // Notify all clients to remove these messages
        removed.forEach(m => io.emit('message_deleted', { msgId: m.id, channel: ch }));
        saveData();
        const logText = `[PURGE] ${actor.username} purged ${removed.length} messages from #${ch}`;
        const log = createSysMsg(logText, 'mod-log');
        addToHistory('mod-log', log);
        broadcastToStaff('message', log);
        console.log(logText);
        socket.emit('admin_result', { action: 'purge', count: removed.length, message: `🗑️ Purged ${removed.length} messages from #${ch}.` });
        break;
      }

      case 'announce': {
        const text = sanitize(message || '', 1000);
        if (!text) return socket.emit('admin_result', { error: 'Announcement text is empty.' });
        const announceMsg = {
          id:             uuidv4(),
          type:           'system',
          content:        text,
          channel:        'general',
          timestamp:      Date.now(),
          isAnnouncement: true,
          annTitle:       sanitize(annTitle || 'Announcement', 80),
          annIcon:        sanitize(annIcon  || '📢', 8),
          annStyle:       ['purple','gold','red','green','pink','blue'].includes(annStyle) ? annStyle : 'purple',
          by:             actor.nickname || actor.username,
        };
        addToHistory('general', announceMsg);
        io.emit('message', announceMsg);
        saveData();
        const logText = `[ANNOUNCE] ${actor.username}: ${annTitle || ''} — ${text.slice(0, 80)}`;
        const log = createSysMsg(logText, 'mod-log');
        addToHistory('mod-log', log);
        broadcastToStaff('message', log);
        console.log(logText);
        socket.emit('admin_result', { action: 'announce', message: '📢 Announcement sent!' });
        break;
      }

      case 'slowmode': {
        const ch   = channel || 'general';
        const secs = Math.max(0, parseInt(seconds) || 0);
        if (secs === 0) {
          delete slowmodeSettings[ch];
        } else {
          slowmodeSettings[ch] = secs;
        }
        io.emit('slowmode_update', { channel: ch, seconds: secs });
        const logText = `[SLOWMODE] ${actor.username} set #${ch} slowmode to ${secs}s`;
        const log = createSysMsg(logText, 'mod-log');
        addToHistory('mod-log', log);
        broadcastToStaff('message', log);
        console.log(logText);
        socket.emit('admin_result', { action: 'slowmode', message: `⏱️ Slowmode set to ${secs}s for #${ch}${secs === 0 ? ' (disabled)' : ''}.` });
        break;
      }

      default:
        socket.emit('admin_result', { error: `Unknown admin command: ${action}` });
    }
  });

  // ── GIF FAVORITES ─────────────────────────────────────────────────────────
  socket.on('gif_favorites_save', ({ favorites }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const acct = getAccountById(sess.userId);
    if (!acct) return;
    if (!Array.isArray(favorites)) return;
    // Sanitize: max 200 favorites, each url max 600 chars
    acct.gifFavorites = favorites
      .filter(f => f && typeof f.url === 'string')
      .slice(0, 200)
      .map(f => ({ url: f.url.slice(0, 600), previewUrl: (f.previewUrl || f.url).slice(0, 600), addedAt: f.addedAt || Date.now() }));
    saveData();
  });

  // ── DM TTS RELAY ─────────────────────────────────────────────────────────
  // Relay a TTS message from caller to the other party in a DM call
  socket.on('dm_tts', ({ peerId, text, speaker }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    const cleanText = sanitize(text || '', 400);
    if (!cleanText) return;
    const targetSocket = getSocketByUserId(peerId);
    targetSocket?.emit('dm_tts', { peerId: sess.userId, text: cleanText, speaker: sanitize(speaker || sess.username, 32) });
  });

  // ── TYPING ────────────────────────────────────────────────────────────────
  socket.on('typing_start', ({ channel }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    socket.broadcast.emit('typing_start', { userId: sess.userId, name: sess.nickname || sess.username, channel });
  });
  socket.on('typing_stop', ({ channel }) => {
    const sess = getOnlineUser(socket.id);
    if (!sess) return;
    socket.broadcast.emit('typing_stop', { userId: sess.userId, channel });
  });

  // ── DISCONNECT ────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const sess = getOnlineUser(socket.id);
    if (sess) {
      // Leave voice if in one
      if (socket._voiceChannel) {
        const vc = socket._voiceChannel;
        if (voiceMembers[vc]) {
          voiceMembers[vc].delete(sess.userId);
          if (voiceMembers[vc].size === 0) delete voiceMembers[vc];
        }
        socket.to(`voice:${vc}`).emit('voice_peer_left', { userId: sess.userId });
        broadcastVoiceMembers(vc);
      }

      // Cancel any pending DM call they initiated
      if (socket._pendingDmCallId) {
        const call = pendingDmCalls[socket._pendingDmCallId];
        if (call) {
          getSocketByUserId(call.calleeId)?.emit('dm_call_cancelled', { callId: socket._pendingDmCallId });
          delete pendingDmCalls[socket._pendingDmCallId];
        }
      }

      delete onlineSockets[socket.id];
      // Note: we do NOT broadcast dm_call_ended to everyone — only the specific peer needs to know
      // That is handled per-call via dm_call_end event or the pending call cleanup above
      const sysMsg = createSysMsg(`${sess.username} left the chat`, 'general');
      addToHistory('general', sysMsg);
      io.emit('message', sysMsg);
      broadcastMembers();
      console.log(`[LEAVE] ${sess.username}`);
    }
  });
});

// ─── START ─────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════╗
║     BC Community Chat Server  v5.1           ║
║     Running on port ${PORT}                     ║
╚══════════════════════════════════════════════╝

  → http://localhost:${PORT}
  → Accounts saved to: ${DATA_FILE}
  → Add your username to OWNER_NAMES above
  → npm install express socket.io cors uuid bcryptjs
  `);
});