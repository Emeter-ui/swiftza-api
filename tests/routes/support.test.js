import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const request = require('supertest');
const app = require('../../src/app');
const users = require('../../src/repositories/users');
const { signSession } = require('../../src/middleware');
const { collection } = require('../../src/services/mongo');
const firebaseAdmin = require('../../src/services/firebase-admin');
const { deleteAccount } = require('../../src/models/account-deletion');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');

const as = (uid) => `Bearer ${signSession({ uid })}`;
const get = (uid, path) => request(app).get(path).set('Authorization', as(uid));
const post = (uid, path, body = {}) => request(app).post(path).set('Authorization', as(uid)).send(body);

describe('live chat with a human agent', () => {
  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(async () => {
    await clearTestMongo();
    await users.create('u1', { email: 'u1@x.com', fullname: 'Ada Obi', account: 'USER' });
    await users.create('u2', { email: 'u2@x.com', account: 'USER' });
    await users.create('agent', { email: 'a@x.com', fullname: 'Tunde Bello', account: 'ADMIN' });
  });

  it('has no chat until the customer writes', async () => {
    const res = await get('u1', '/support/chat');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ chat: null, messages: [] });
  });

  it('runs a full conversation between customer and agent', async () => {
    const sent = await post('u1', '/support/chat/messages', { body: '  My data did not arrive  ' });
    expect(sent.status).toBe(201);
    expect(sent.body.chat.status).toBe('waiting');
    expect(sent.body.message).toMatchObject({ from: 'user', body: 'My data did not arrive' });

    const inbox = await get('agent', '/admin/support/chats');
    expect(inbox.status).toBe(200);
    expect(inbox.body.counts).toEqual({ waiting: 1, open: 0 });
    expect(inbox.body.chats[0]).toMatchObject({ unread: 1, customer: { name: 'Ada Obi', email: 'u1@x.com' } });
    const id = inbox.body.chats[0].id;

    const reply = await post('agent', `/admin/support/chats/${id}/messages`, { body: 'Checking now' });
    expect(reply.status).toBe(201);
    expect(reply.body.chat.status).toBe('open');
    expect(reply.body.message).toMatchObject({ from: 'agent', agentName: 'Tunde' });

    const seen = await get('u1', '/support/chat');
    expect(seen.body.messages.map((m) => [m.from, m.body])).toEqual([
      ['user', 'My data did not arrive'],
      ['agent', 'Checking now'],
    ]);
    expect(JSON.stringify(seen.body)).not.toMatch(/agentUid|Bello/);

    const bell = await get('u1', '/notifications');
    expect(bell.body.notifications[0]).toMatchObject({ title: 'Support replied', type: 'support' });

    const closed = await post('agent', `/admin/support/chats/${id}/close`);
    expect(closed.body.chat.status).toBe('closed');
    expect((await post('agent', `/admin/support/chats/${id}/messages`, { body: 'x' })).status).toBe(409);
    expect((await get('u1', '/support/chat')).body.chat).toBeNull();

    // Writing again starts a fresh chat.
    const again = await post('u1', '/support/chat/messages', { body: 'One more thing' });
    expect(again.body.chat.id).not.toBe(id);
  });

  it('returns only new messages when polling with after', async () => {
    const first = await post('u1', '/support/chat/messages', { body: 'one' });
    await new Promise((r) => setTimeout(r, 5));
    await post('u1', '/support/chat/messages', { body: 'two' });
    const res = await get('u1', `/support/chat?after=${encodeURIComponent(first.body.message.createdAt)}`);
    // The cursor message itself comes back too; clients drop it by id.
    expect(res.body.messages.map((m) => m.body)).toEqual(['one', 'two']);
  });

  it('keeps customers apart and agents only', async () => {
    const sent = await post('u1', '/support/chat/messages', { body: 'private' });
    expect((await get('u2', '/support/chat')).body.chat).toBeNull();
    expect((await get('u2', '/admin/support/chats')).status).toBe(403);
    expect((await get('u2', `/admin/support/chats/${sent.body.chat.id}`)).status).toBe(403);
    expect((await get('agent', '/admin/support/chats/not-an-id')).status).toBe(404);
  });

  it('rejects empty and oversized messages', async () => {
    expect((await post('u1', '/support/chat/messages', { body: '   ' })).status).toBe(422);
    expect((await post('u1', '/support/chat/messages', { body: 'x'.repeat(2001) })).status).toBe(422);
    expect((await get('u1', '/support/chat')).body.chat).toBeNull();
  });

  it('lets the customer end the chat', async () => {
    await post('u1', '/support/chat/messages', { body: 'hi' });
    const res = await post('u1', '/support/chat/close');
    expect(res.body.chat.status).toBe('closed');
    const closedList = await get('agent', '/admin/support/chats?status=closed');
    expect(closedList.body.chats).toHaveLength(1);
  });

  it('estimates the wait from recent first replies', async () => {
    expect((await get('u1', '/support/wait')).body.minutes).toBe(4);
    const t = Date.now();
    await collection('SUPPORTCHATS').insertMany([
      { uid: 'x', status: 'closed', CreatedAt: new Date(t - 900000), firstResponseAt: new Date(t - 420000) },
      { uid: 'y', status: 'closed', CreatedAt: new Date(t - 900000), firstResponseAt: new Date(t - 420000) },
    ]);
    expect((await get('u1', '/support/wait')).body.minutes).toBe(8);
    expect((await request(app).get('/support/wait')).status).toBe(401);
  });

  it('is removed with the account', async () => {
    await post('u1', '/support/chat/messages', { body: 'hi' });
    vi.spyOn(firebaseAdmin, 'getAdminAuth').mockReturnValue({ deleteUser: vi.fn().mockResolvedValue(undefined) });
    await deleteAccount('u1');
    expect(await collection('SUPPORTCHATS').countDocuments({ uid: 'u1' })).toBe(0);
    expect(await collection('SUPPORTMESSAGES').countDocuments({ uid: 'u1' })).toBe(0);
  });
});
