import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

const request = require('supertest');
const app = require('../../src/app');
const { collection } = require('../../src/services/mongo');
const { startTestMongo, stopTestMongo, clearTestMongo } = require('../helpers/mongo');

describe('POST /waitlist (public)', () => {
  beforeAll(startTestMongo);
  afterAll(stopTestMongo);
  beforeEach(clearTestMongo);

  it('adds an email and returns its position', async () => {
    const res = await request(app).post('/waitlist').send({ email: 'First@Test.com ' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, position: 1 });

    const res2 = await request(app).post('/waitlist').send({ email: 'second@test.com' });
    expect(res2.body.position).toBe(2);

    const doc = await collection('waitlist').findOne({ email: 'first@test.com' });
    expect(doc).toBeTruthy();
    expect(doc.joinedAt).toBeInstanceOf(Date);
  });

  it('rejects an invalid email', async () => {
    const res = await request(app).post('/waitlist').send({ email: 'nope' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
  });

  it('rejects a duplicate, ignoring case', async () => {
    await collection('waitlist').insertOne({ email: 'Dup@Test.com', joinedAt: new Date() });
    const res = await request(app).post('/waitlist').send({ email: 'dup@test.com' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ALREADY_ON_WAITLIST');
  });

  it('does not require auth and does not clash with the admin listing', async () => {
    const res = await request(app).get('/admin/waitlist');
    expect(res.status).toBe(401);
  });
});
