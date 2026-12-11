const { ObjectId } = require('mongodb');
const { collection } = require('../services/mongo');
const notifications = require('./notifications');
const { validationFailed, AppError } = require('./errors');

// Live chat with a human agent. One customer has at most one chat that is not
// closed; writing after it closes starts a new one. Clients poll, because the
// API runs on serverless hosts that cannot hold a socket open.
const CHATS = 'SUPPORTCHATS';
const MESSAGES = 'SUPPORTMESSAGES';
const MAX_BODY = 2000;
const MESSAGE_LIMIT = 200;
const DEFAULT_WAIT_MIN = 4;

const STATUS = Object.freeze({ WAITING: 'waiting', OPEN: 'open', CLOSED: 'closed' });

function cleanBody(value) {
  const body = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!body) throw validationFailed('Message cannot be empty');
  if (body.length > MAX_BODY) throw validationFailed(`Message is too long (max ${MAX_BODY} characters)`);
  return body;
}

function parseAfter(value) {
  if (!value) return null;
  const at = new Date(String(value));
  return Number.isNaN(at.getTime()) ? null : at;
}

function toObjectId(id) {
  const text = String(id ?? '');
  if (!ObjectId.isValid(text)) throw new AppError('NOT_FOUND', 'Chat not found', 404, { id: text });
  return new ObjectId(text);
}

const presentMessage = (m) => ({
  id: m._id.toHexString(),
  from: m.from,
  body: m.body,
  agentName: m.from === 'agent' ? (m.agentName || 'Swiftza Support') : null,
  createdAt: m.CreatedAt.toISOString(),
});

const presentChat = (c, { forAgent = false } = {}) => ({
  id: c._id.toHexString(),
  status: c.status,
  createdAt: c.CreatedAt.toISOString(),
  lastMessageAt: c.lastMessageAt ? c.lastMessageAt.toISOString() : null,
  lastMessage: c.lastMessage ?? null,
  closedAt: c.closedAt ? c.closedAt.toISOString() : null,
  ...(forAgent
    ? { customer: c.customer || null, unread: c.unreadForAgent || 0 }
    : { unread: c.unreadForUser || 0 }),
});

async function messagesOf(chatId, after) {
  const query = { chatId };
  // $gte, not $gt: two messages can share a millisecond. Clients drop the
  // repeats by id.
  if (after) query.CreatedAt = { $gte: after };
  const rows = await collection(MESSAGES).find(query).sort({ CreatedAt: 1, _id: 1 }).limit(MESSAGE_LIMIT).toArray();
  return rows.map(presentMessage);
}

// Average time to the first agent reply over recent chats, so the "~N min
// wait" on the Live Chat screen reflects how the team is actually doing.
async function estimatedWaitMinutes() {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [stats] = await collection(CHATS).aggregate([
    { $match: { firstResponseAt: { $type: 'date' }, CreatedAt: { $gte: since } } },
    { $sort: { CreatedAt: -1 } },
    { $limit: 20 },
    { $group: { _id: null, avg: { $avg: { $subtract: ['$firstResponseAt', '$CreatedAt'] } } } },
  ]).toArray();
  if (!stats || !Number.isFinite(stats.avg)) return DEFAULT_WAIT_MIN;
  return Math.max(1, Math.min(60, Math.round(stats.avg / 60000)));
}

async function activeChatFor(uid) {
  return collection(CHATS).findOne({ uid: String(uid), status: { $ne: STATUS.CLOSED } }, { sort: { CreatedAt: -1 } });
}

// --- Customer side ---------------------------------------------------------

async function getForUser(uid, { after } = {}) {
  const chat = await activeChatFor(uid);
  if (!chat) return { chat: null, messages: [] };
  const messages = await messagesOf(chat._id, parseAfter(after));
  if (chat.unreadForUser) {
    await collection(CHATS).updateOne({ _id: chat._id }, { $set: { unreadForUser: 0 } });
  }
  return { chat: presentChat({ ...chat, unreadForUser: 0 }), messages };
}

async function sendFromUser(uid, rawBody) {
  const body = cleanBody(rawBody);
  const owner = String(uid);
  const now = new Date();
  let chat = await activeChatFor(owner);

  if (!chat) {
    const user = await collection('USERS').findOne({ _id: owner }, { projection: { fullname: 1, username: 1, email: 1, phone: 1 } });
    chat = {
      _id: new ObjectId(),
      uid: owner,
      status: STATUS.WAITING,
      customer: {
        uid: owner,
        name: user?.fullname || user?.username || null,
        email: user?.email || null,
        phone: user?.phone || null,
      },
      CreatedAt: now,
      unreadForAgent: 0,
      unreadForUser: 0,
    };
    await collection(CHATS).insertOne(chat);
  }

  const message = { _id: new ObjectId(), chatId: chat._id, uid: owner, from: 'user', body, CreatedAt: now };
  await collection(MESSAGES).insertOne(message);
  await collection(CHATS).updateOne(
    { _id: chat._id },
    { $set: { lastMessageAt: now, lastMessage: body.slice(0, 140) }, $inc: { unreadForAgent: 1 } }
  );
  const fresh = await collection(CHATS).findOne({ _id: chat._id });
  return { chat: presentChat(fresh), message: presentMessage(message) };
}

async function closeForUser(uid) {
  const chat = await activeChatFor(uid);
  if (!chat) return { chat: null };
  await close(chat, 'user');
  return { chat: presentChat(await collection(CHATS).findOne({ _id: chat._id })) };
}

// --- Agent side ------------------------------------------------------------

async function listForAgent({ status = 'active' } = {}) {
  const query = status === 'closed' ? { status: STATUS.CLOSED } : { status: { $ne: STATUS.CLOSED } };
  const rows = await collection(CHATS)
    .find(query)
    .sort(status === 'closed' ? { closedAt: -1 } : { lastMessageAt: -1, CreatedAt: -1 })
    .limit(100)
    .toArray();
  const [waiting, open] = await Promise.all([
    collection(CHATS).countDocuments({ status: STATUS.WAITING }),
    collection(CHATS).countDocuments({ status: STATUS.OPEN }),
  ]);
  return { chats: rows.map((c) => presentChat(c, { forAgent: true })), counts: { waiting, open } };
}

async function loadForAgent(id) {
  const chat = await collection(CHATS).findOne({ _id: toObjectId(id) });
  if (!chat) throw new AppError('NOT_FOUND', 'Chat not found', 404, { id });
  return chat;
}

async function getForAgent(id, { after } = {}) {
  const chat = await loadForAgent(id);
  const messages = await messagesOf(chat._id, parseAfter(after));
  if (chat.unreadForAgent) {
    await collection(CHATS).updateOne({ _id: chat._id }, { $set: { unreadForAgent: 0 } });
  }
  return { chat: presentChat({ ...chat, unreadForAgent: 0 }, { forAgent: true }), messages };
}

async function sendFromAgent(id, agentUid, rawBody) {
  const body = cleanBody(rawBody);
  const chat = await loadForAgent(id);
  if (chat.status === STATUS.CLOSED) throw new AppError('CHAT_CLOSED', 'This chat has been closed', 409);

  const agent = await collection('USERS').findOne({ _id: String(agentUid) }, { projection: { fullname: 1, username: 1 } });
  // First name only: customers see who is helping them, not the full record.
  const agentName = String(agent?.fullname || agent?.username || '').trim().split(/\s+/)[0] || 'Swiftza Support';
  const now = new Date();
  const message = { _id: new ObjectId(), chatId: chat._id, uid: chat.uid, from: 'agent', agentUid: String(agentUid), agentName, body, CreatedAt: now };
  await collection(MESSAGES).insertOne(message);

  const set = { status: STATUS.OPEN, lastMessageAt: now, lastMessage: body.slice(0, 140), agentUid: String(agentUid) };
  if (!chat.firstResponseAt) set.firstResponseAt = now;
  await collection(CHATS).updateOne({ _id: chat._id }, { $set: set, $inc: { unreadForUser: 1 } });

  // Only the first reply notifies, so a back-and-forth does not flood the bell.
  if (!chat.firstResponseAt) {
    await notifications.notify(chat.uid, { title: 'Support replied', body: `${agentName} replied to your chat.`, type: 'support' });
  }
  return { chat: presentChat(await collection(CHATS).findOne({ _id: chat._id }), { forAgent: true }), message: presentMessage(message) };
}

async function closeForAgent(id, agentUid) {
  const chat = await loadForAgent(id);
  if (chat.status !== STATUS.CLOSED) await close(chat, 'agent', agentUid);
  return { chat: presentChat(await collection(CHATS).findOne({ _id: chat._id }), { forAgent: true }) };
}

async function close(chat, by, agentUid) {
  const now = new Date();
  const note = by === 'user' ? 'Chat ended by customer.' : 'Chat ended by Swiftza Support.';
  await collection(MESSAGES).insertOne({ _id: new ObjectId(), chatId: chat._id, uid: chat.uid, from: 'system', body: note, CreatedAt: now });
  await collection(CHATS).updateOne(
    { _id: chat._id },
    { $set: { status: STATUS.CLOSED, closedAt: now, closedBy: by, ...(agentUid ? { closedByUid: String(agentUid) } : {}) } }
  );
}

module.exports = {
  STATUS,
  MAX_BODY,
  estimatedWaitMinutes,
  getForUser,
  sendFromUser,
  closeForUser,
  listForAgent,
  getForAgent,
  sendFromAgent,
  closeForAgent,
};
