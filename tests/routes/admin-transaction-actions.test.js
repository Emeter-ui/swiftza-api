import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');
const { collection } = require('../../src/services/mongo');
const app = require('../../src/app');
const P = require('../../src/presenters');

const asAdmin = () => `Bearer ${jwt.sign({ uid: 'admin-1', account: 'ADMIN' }, process.env.JWT_SECRET || 'test-secret')}`;
const asUser  = () => `Bearer ${jwt.sign({ uid: 'user-1', account: 'USER' }, process.env.JWT_SECRET || 'test-secret')}`;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

// A PayBeta airtime purchase we recorded as delivered, which PayBeta later
// reversed on their side. Before this, nothing in admin could ask about it
// (only held rows were askable) or refund it (only held rows were reversible).
async function seedDelivered(ref = 'pur_ok1', extra = {}) {
  await collection('WALLETTRANSACTIONS').insertOne({
    _id: ref, transref: ref, uid: 'user-1', amount: 500, status: 'success', mode: 'debit',
    channel: 'Airtime', prevBal: 1500, newBal: 1000, CreatedAt: new Date(),
    details: { phone: '08012345678', network: 'MTN' }, ...extra,
  });
  await collection('TRANSACTIONS').insertOne({
    _id: ref, transref: ref, uid: 'user-1', transType: 'Airtime', amount: 500, status: 'success',
    provider: 'paybeta', providerReference: 'API-1', message: 'Airtime purchased successfully',
    details: { phone: '08012345678', network: 'MTN' }, CreatedAt: new Date(),
  });
}

describe('admin transaction detail, requery and reverse', () => {
  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(async () => {
    process.env.PROVIDER_PAYBETA_API_KEY = 'k';
    await clearTestMongo();
    await collection('USERS').insertMany([
      { _id: 'admin-1', account: 'ADMIN', setUpProcess: true, balance: 0 },
      { _id: 'user-1', account: 'USER', balance: 1000, username: 'ada', email: 'ada@example.com', phone: '08099999999' },
    ]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('refuses a non-admin', async () => {
    await seedDelivered();
    expect((await request(app).get('/admin/transactions/pur_ok1').set('Authorization', asUser())).status).toBe(403);
    expect((await request(app).post('/admin/transactions/pur_ok1/reverse').set('Authorization', asUser()).send({ reason: 'x' })).status).toBe(403);
  });

  it('shows the full detail of one purchase', async () => {
    await seedDelivered();
    const res = await request(app).get('/admin/transactions/pur_ok1').set('Authorization', asAdmin());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      reference: 'pur_ok1', kind: 'airtime', amount: 500, status: 'success', provider: 'paybeta',
      user: { username: 'ada', email: 'ada@example.com' },
      details: { phone: '08012345678', network: 'MTN' },
      actions: { requery: true, reverse: true, settle: false },
    });
  });

  it('requeries a delivered purchase with the provider that handled it, writing nothing', async () => {
    await seedDelivered();
    let sent;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent = { url, body: JSON.parse(init.body) };
      return reply({ status: 'failed', code: '02', message: 'Transaction reversed' }, 400);
    });
    const res = await request(app).post('/admin/transactions/pur_ok1/requery').set('Authorization', asAdmin());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'failed', provider: 'paybeta' });
    // PayBeta knows the purchase by our transref.
    expect(sent.url).toMatch(/paybeta.*transaction\/query$/);
    expect(sent.body.reference).toBe('pur_ok1');
    expect((await collection('WALLETTRANSACTIONS').findOne({ _id: 'pur_ok1' })).status).toBe('success');
    expect((await collection('USERS').findOne({ _id: 'user-1' })).balance).toBe(1000);
  });

  it('reverses a delivered purchase once, audited, and marks the receipt failed', async () => {
    await seedDelivered();
    const res = await request(app).post('/admin/transactions/pur_ok1/reverse')
      .set('Authorization', asAdmin()).send({ reason: 'PayBeta reversed it', providerStatus: 'failed' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'reversed', restored: 1500, from: 'success' });

    expect((await collection('USERS').findOne({ _id: 'user-1' })).balance).toBe(1500);
    const w = await collection('WALLETTRANSACTIONS').findOne({ _id: 'pur_ok1' });
    expect(w).toMatchObject({ status: 'reversed', mode: 'credit-reversal', reversedBy: 'admin-1' });
    const t = await collection('TRANSACTIONS').findOne({ _id: 'pur_ok1' });
    expect(t).toMatchObject({ status: 'failed', transType: 'Airtime-Reversed' });
    const audit = await collection('AUDITLOG').findOne({ action: 'transaction.reverse' });
    expect(audit).toMatchObject({ adminUid: 'admin-1', targetUid: 'user-1', transref: 'pur_ok1', amount: 500 });

    // A second click must not refund twice.
    const again = await request(app).post('/admin/transactions/pur_ok1/reverse')
      .set('Authorization', asAdmin()).send({ reason: 'again' });
    expect(again.status).toBe(422);
    expect((await collection('USERS').findOne({ _id: 'user-1' })).balance).toBe(1500);
  });

  it('refuses without a reason, for a purchase still in flight, and for a top-up', async () => {
    await seedDelivered();
    expect((await request(app).post('/admin/transactions/pur_ok1/reverse').set('Authorization', asAdmin()).send({})).status).toBe(422);

    await seedDelivered('pur_live', { status: 'pending' });
    expect((await request(app).post('/admin/transactions/pur_live/reverse').set('Authorization', asAdmin()).send({ reason: 'x' })).status).toBe(422);

    await collection('WALLETTRANSACTIONS').insertOne({ _id: 'fund_1', uid: 'user-1', amount: 900, status: 'success', mode: 'credit', CreatedAt: new Date() });
    expect((await request(app).post('/admin/transactions/fund_1/reverse').set('Authorization', asAdmin()).send({ reason: 'x' })).status).toBe(422);
    expect((await collection('USERS').findOne({ _id: 'user-1' })).balance).toBe(1000);
  });

  it('sends a guest checkout to the guest-order refund instead', async () => {
    await seedDelivered();
    await collection('GUESTORDERS').insertOne({ _id: 'g1', purchaseRef: 'pur_ok1', status: 'delivered' });
    const res = await request(app).post('/admin/transactions/pur_ok1/reverse').set('Authorization', asAdmin()).send({ reason: 'x' });
    expect(res.status).toBe(422);
    expect((await collection('USERS').findOne({ _id: 'user-1' })).balance).toBe(1000);
  });

  it('404s an unknown reference', async () => {
    expect((await request(app).get('/admin/transactions/nope_123').set('Authorization', asAdmin())).status).toBe(404);
  });
});

describe('customer transaction details', () => {
  it('passes stored details through, display keys only', () => {
    const out = P.transaction({ docid: 'p1', transType: 'Data', details: { phone: '080', network: 'MTN', plan: '1GB', secret: 'x' } });
    expect(out.details).toEqual({ phone: '080', network: 'MTN', plan: '1GB' });
  });

  it('reads the recipient out of an older row\'s provider response', () => {
    const raw = JSON.stringify({ status: 'successful', data: { phoneNumber: '08011112222', token: '0' } });
    expect(P.transaction({ docid: 'p2', transType: 'Airtime', raw }).details).toEqual({ phone: '08011112222' });
    const meter = JSON.stringify({ data: { meterNumber: '4501', token: '1234-5678', units: '12.5' } });
    expect(P.transaction({ docid: 'p3', transType: 'Electricity', raw: meter }).details).toEqual({ meter: '4501', token: '1234-5678', units: '12.5' });
    // Truncated raw (not JSON) is simply ignored.
    expect(P.transaction({ docid: 'p4', transType: 'Airtime', raw: '{"data":{"pho' }).details).toEqual({});
  });
});
