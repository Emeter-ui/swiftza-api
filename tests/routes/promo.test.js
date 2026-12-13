import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../../src/app');
const users = require('../../src/repositories/users');
const catalogRepo = require('../../src/repositories/catalog');
const { collection } = require('../../src/services/mongo');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');

const auth = () => `Bearer ${jwt.sign({ uid: 'user-1', account: 'USER' }, process.env.JWT_SECRET, { subject: 'user-1' })}`;
const balance = async () => (await collection('USERS').findOne({ _id: 'user-1' })).balance;
const stubFetch = (body, status = 200) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status, text: async () => JSON.stringify(body) });

describe('promo codes on data', () => {
  let promoPlan;
  let otherPlan;

  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(async () => {
    await clearTestMongo();
    await users.create('user-1', { email: 'u@x.com', account: 'USER', balance: 1000 });
    await catalogRepo.insertMany('NETWORKS', [{ name: 'Glo', id: 2, smeapiNetworkId: 2, active: true }]);
    await catalogRepo.insertMany('DATAPACKS', [
      { dataId: 118, smeapiDataPlanId: 118, Network: 'GLO', planType: 'Share', Size: '1.5GB', Validity: '1day', Amount: '₦385.0', active: true },
      { dataId: 119, smeapiDataPlanId: 119, Network: 'GLO', planType: 'Share', Size: '3GB', Validity: '1day', Amount: '₦700.0', active: true },
    ]);
    const plans = (await request(app).get('/catalog/data-plans')).body;
    promoPlan = plans.find((p) => p.size === '1.5GB').id;
    otherPlan = plans.find((p) => p.size === '3GB').id;
    await collection('PROMOCODES').insertOne({ _id: 'TESTING-PROMO', active: true, service: 'data', prices: { [promoPlan]: 280 }, uses: 0 });
  });
  afterEach(() => vi.restoreAllMocks());

  const check = (code, planId) => request(app).post('/promo/check').set('Authorization', auth()).send({ code, service: 'data', planId });
  const buy = (body) => request(app).post('/buy-data').set('Authorization', auth())
    .send({ network: 'Glo', phone: '08050000000', ...body });

  it('quotes the promo price, ignoring case and spaces', async () => {
    const res = await check('  testing-promo ', promoPlan);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ code: 'TESTING-PROMO', price: 280, listPrice: 385, discount: 105 });
  });

  it('refuses an unknown code, another plan, and a switched-off code', async () => {
    expect((await check('NOPE', promoPlan)).status).toBe(422);
    const other = await check('TESTING-PROMO', otherPlan);
    expect(other.status).toBe(422);
    expect(other.body.message || other.body.msg || JSON.stringify(other.body)).toMatch(/doesn't apply to this plan/);
    await collection('PROMOCODES').updateOne({ _id: 'TESTING-PROMO' }, { $set: { active: false } });
    expect((await check('TESTING-PROMO', promoPlan)).status).toBe(422);
  });

  it('charges the promo price and records the code on the purchase', async () => {
    stubFetch({ Status: 'successful', ident: 'p-1' });
    const res = await buy({ planId: promoPlan, promoCode: 'testing-promo' });
    expect(res.status).toBe(200);
    expect(await balance()).toBe(720);
    const tx = await collection('TRANSACTIONS').findOne({ transref: res.body.reference });
    expect(Number(tx.amount)).toBe(280);
    expect(tx.details).toMatchObject({ promoCode: 'TESTING-PROMO', listPrice: '385', discount: '105' });
    expect((await collection('PROMOCODES').findOne({ _id: 'TESTING-PROMO' })).uses).toBe(1);
  });

  it('charges the normal price without a code', async () => {
    stubFetch({ Status: 'successful', ident: 'p-1' });
    await buy({ planId: promoPlan });
    expect(await balance()).toBe(615);
  });

  it('refuses the purchase, charging nothing, when the code does not apply', async () => {
    const res = await buy({ planId: otherPlan, promoCode: 'TESTING-PROMO' });
    expect(res.status).toBe(422);
    expect(await balance()).toBe(1000);
  });

  it('gives the use back when the provider declines and the wallet is refunded', async () => {
    stubFetch({ error: 'Plan unavailable' });
    await buy({ planId: promoPlan, promoCode: 'TESTING-PROMO' });
    expect(await balance()).toBe(1000);
    expect((await collection('PROMOCODES').findOne({ _id: 'TESTING-PROMO' })).uses).toBe(0);
  });

  it('stops at the use limit', async () => {
    await collection('PROMOCODES').updateOne({ _id: 'TESTING-PROMO' }, { $set: { maxUses: 1 } });
    stubFetch({ Status: 'successful', ident: 'p-1' });
    await buy({ planId: promoPlan, promoCode: 'TESTING-PROMO' });
    const second = await buy({ planId: promoPlan, promoCode: 'TESTING-PROMO' });
    expect(second.status).toBe(422);
    expect(await balance()).toBe(720);
  });

  it('needs a signed-in customer to check a code', async () => {
    expect((await request(app).post('/promo/check').send({ code: 'TESTING-PROMO', planId: promoPlan })).status).toBe(401);
  });
});
