import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const users = require('../../src/repositories/users');
const pins = require('../../src/models/pin');
const firebaseAdmin = require('../../src/services/firebase-admin');
const { authfunc } = require('../../src/services/index');
const { collection } = require('../../src/services/mongo');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');

const auth = () => `Bearer ${jwt.sign({ uid: 'user-1', account: 'USER' }, process.env.JWT_SECRET, { subject: 'user-1' })}`;

describe('POST /account/delete', () => {
  let deleteUser;
  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(async () => {
    await clearTestMongo();
    await users.create('user-1', { email: 'u@x.com', account: 'USER', balance: 0, fullname: 'A Person', phone: '08030000000' });
    deleteUser = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(firebaseAdmin, 'getAdminAuth').mockReturnValue({ deleteUser });
  });
  afterEach(() => vi.restoreAllMocks());

  it('deletes the login and personal data with the right PIN, keeping transactions', async () => {
    await pins.create('user-1', '1234');
    await collection('USERNOTIFICATIONS').insertOne({ uid: 'user-1', title: 't' });
    await collection('TRANSACTIONS').insertOne({ uid: 'user-1', amount: 100 });

    const res = await request(app).post('/account/delete').set('Authorization', auth()).send({ pin: '1234' });

    expect(res.status).toBe(200);
    expect(deleteUser).toHaveBeenCalledWith('user-1');
    expect(await users.findByUid('user-1')).toBeNull();
    expect(await pins.hasPin('user-1')).toBe(false);
    expect(await collection('USERNOTIFICATIONS').countDocuments({ uid: 'user-1' })).toBe(0);
    expect(await collection('TRANSACTIONS').countDocuments({ uid: 'user-1' })).toBe(1);
  });

  it('refuses a wrong PIN and changes nothing', async () => {
    await pins.create('user-1', '1234');
    const res = await request(app).post('/account/delete').set('Authorization', auth()).send({ pin: '9999' });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(deleteUser).not.toHaveBeenCalled();
    expect(await users.findByUid('user-1')).not.toBeNull();
  });

  it('refuses while the wallet still holds money', async () => {
    await users.update('user-1', { balance: 250 });
    await pins.create('user-1', '1234');
    const res = await request(app).post('/account/delete').set('Authorization', auth()).send({ pin: '1234' });

    expect(res.status).toBe(409);
    expect(res.body.code ?? res.body.error?.code).toBe('BALANCE_NOT_EMPTY');
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('uses the password when the account has no PIN', async () => {
    const login = vi.spyOn(authfunc, 'login').mockResolvedValue({ user: { uid: 'user-1' } });
    vi.spyOn(authfunc, 'signout').mockResolvedValue(undefined);

    const res = await request(app).post('/account/delete').set('Authorization', auth()).send({ password: 'secret1' });

    expect(res.status).toBe(200);
    expect(login).toHaveBeenCalledWith('u@x.com', 'secret1');
  });

  it('requires a session', async () => {
    const res = await request(app).post('/account/delete').send({ pin: '1234' });
    expect(res.status).toBe(401);
  });
});
