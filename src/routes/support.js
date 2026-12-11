const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const support = require('../models/support');
const { asyncHandler, requireAuth } = require('../middleware');

// Live chat with a human agent (customer side). The admin side lives in
// routes/admin/support.js.

// Per account, not per address: a customer on a shared network is not
// throttled by their neighbours.
const sendLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `support:${req.user?.uid}`,
  validate: { keyGeneratorIpFallback: false },
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { status: 'error', code: 'RATE_LIMITED', msg: 'You are sending messages too quickly. Please wait a moment.' },
});

router.get('/support/wait', requireAuth, asyncHandler(async (req, res) => {
  res.json({ minutes: await support.estimatedWaitMinutes() });
}));

router.get('/support/chat', requireAuth, asyncHandler(async (req, res) => {
  res.json(await support.getForUser(req.user.uid, { after: req.query.after }));
}));

router.post('/support/chat/messages', requireAuth, sendLimit, asyncHandler(async (req, res) => {
  res.status(201).json(await support.sendFromUser(req.user.uid, req.body?.body));
}));

router.post('/support/chat/close', requireAuth, asyncHandler(async (req, res) => {
  res.json(await support.closeForUser(req.user.uid));
}));

module.exports = router;
