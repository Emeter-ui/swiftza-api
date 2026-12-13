import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const users = require('../../src/repositories/users');
const funding = require('../../src/models/funding');
const { collection } = require('../../src/services/mongo');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');

// A top-up the webhook and the app's own check both missed stays "pending"
// with the money on Paystack. The admin re-check asks Paystack and credits it
// through the same path, exactly once.

const token = (uid, account) => `Bearer ${jwt.sign({ uid, account }, process.env.JWT_SECRET, { subject: uid })}`;
const asAdmin = () => token('admin-1', 'ADMIN');
const asUser = () => token('user-1', 'USER');
const balance = async () => (await collection('USERS').findOne({ _id: 'user-1' })).balance;

function paystackSays(status, body) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status, text: async () => JSON.stringify(body) });
}
const paid = (reference, kobo) => paystackSays(200, { status: true, data: { status: 'success', reference, amount: kobo, channel: 'card', metadata: {} } });
const recheck = (ref, auth = asAdmin()) => request(app).post(`/admin/funding/${ref}/recheck`).set('Authorization', auth);

describe('admin funding re-check', () => {
  let reference;

  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(async () => {
    await clearTestMongo();
    await users.create('admin-1', { email: 'admin@swiftza.app', account: 'ADMIN' });
    await users.create('user-1', { email: 'u@x.com', fullname: 'Ada Obi', account: 'USER', balance: 800 });
    ({ reference } = await funding.initialize({ uid: 'user-1', email: 'u@x.com', amount: 2000, method: 'card' }));
  });
  afterEach(() => vi.restoreAllMocks());

  it('is admin only', async () => {
    expect((await recheck(reference, asUser())).status).toBe(403);
    expect((await request(app).get('/admin/funding/pending').set('Authorization', asUser())).status).toBe(403);
  });

  it('lists the pending top-up with its owner', async () => {
    const res = await request(app).get('/admin/funding/pending').set('Authorization', asAdmin());
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([expect.objectContaining({ reference, uid: 'user-1', name: 'Ada Obi', amount: 2000 })]);
  });

  it('credits a paid top-up once, audits it, and takes it off the pending list', async () => {
    const intent = await collection('FUNDINGINTENTS').findOne({ _id: reference });
    paid(reference, intent.quote.chargeKobo);

    const first = await recheck(reference);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ result: 'credited', uid: 'user-1', name: 'Ada Obi', credited: intent.quote.creditKobo / 100 });
    const after = 800 + intent.quote.creditKobo / 100;
    expect(await balance()).toBe(after);
    expect(await collection('AUDITLOG').countDocuments({ action: 'funding.recheck-credit', targetUid: 'user-1' })).toBe(1);

    const again = await recheck(reference);
    expect(again.body.result).toBe('already_credited');
    expect(await balance()).toBe(after);
    expect(await collection('WALLETTRANSACTIONS').countDocuments({})).toBe(1);

    const list = await request(app).get('/admin/funding/pending').set('Authorization', asAdmin());
    expect(list.body.items).toEqual([]);
  });

  it('credits nothing when Paystack says the payment was abandoned', async () => {
    paystackSays(200, { status: true, data: { status: 'abandoned', reference, amount: 200000 } });
    const res = await recheck(reference);
    expect(res.body).toMatchObject({ result: 'not_paid', paystackStatus: 'abandoned' });
    expect(await balance()).toBe(800);
    const intent = await collection('FUNDINGINTENTS').findOne({ _id: reference });
    expect(intent.status).toBe('pending');
    expect(intent.lastCheck.paystackStatus).toBe('abandoned');
  });

  it('reports a reference Paystack has never seen', async () => {
    paystackSays(400, { status: false, message: 'Transaction reference not found' });
    const res = await recheck(reference);
    expect(res.body.result).toBe('not_found');
    expect(await balance()).toBe(800);
  });

  it('rejects a malformed reference without calling Paystack', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    expect((await recheck('a b')).status).toBe(422);
    expect(fetch).not.toHaveBeenCalled();
  });
});
