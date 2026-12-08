import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const users = require('../../src/repositories/users');
const { collection } = require('../../src/services/mongo');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');

const token = (uid) => `Bearer ${jwt.sign({ uid, account: 'USER' }, process.env.JWT_SECRET, { subject: uid })}`;
const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
const charge = (body) => request(app).post('/fund-wallet/charge').set('Authorization', token('user-1')).send(body);
const sentBody = (fetch) => JSON.parse(fetch.mock.calls[0][1].body);

describe('POST /fund-wallet/charge', () => {
  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(async () => {
    await clearTestMongo();
    await users.create('user-1', { email: 'u@x.com', account: 'USER', balance: 0 });
  });
  afterEach(() => vi.restoreAllMocks());

  it('opay: charges OPay directly under a recorded intent and returns the OPay url', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply(200, { status: true, data: { status: 'open_url', url: 'https://standard.paystack.co/bank/ibank/171/1' } }));
    const res = await charge({ amount: 1000, method: 'opay' });
    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://standard.paystack.co/bank/ibank/171/1');
    expect(res.body.reference).toMatch(/^SWZ-/);
    expect(fetch.mock.calls[0][0]).toMatch(/\/charge$/);
    expect(sentBody(fetch)).toMatchObject({ email: 'u@x.com', amount: res.body.chargeKobo, reference: res.body.reference, bank: { code: '999992' } });
    expect(await collection('FUNDINGINTENTS').findOne({ _id: res.body.reference })).toMatchObject({ uid: 'user-1', method: 'card' });
  });

  it('rejects an unknown method before charging', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    const res = await charge({ amount: 1000, method: 'transfer' });
    expect(res.status).toBe(422);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports the method unavailable when Paystack refuses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply(400, { status: false, message: 'Bank not supported' }));
    const res = await charge({ amount: 1000, method: 'opay' });
    expect(res.status).toBe(503);
  });
});
