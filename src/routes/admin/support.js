const express = require('express');
const router = express.Router();
const support = require('../../models/support');
const { asyncHandler } = require('../../middleware');

// Live chat inbox for agents. Mounted behind requireAdmin in app.js.

router.get('/support/chats', asyncHandler(async (req, res) => {
  res.json(await support.listForAgent({ status: req.query.status === 'closed' ? 'closed' : 'active' }));
}));

router.get('/support/chats/:id', asyncHandler(async (req, res) => {
  res.json(await support.getForAgent(req.params.id, { after: req.query.after }));
}));

router.post('/support/chats/:id/messages', asyncHandler(async (req, res) => {
  res.status(201).json(await support.sendFromAgent(req.params.id, req.user.uid, req.body?.body));
}));

router.post('/support/chats/:id/close', asyncHandler(async (req, res) => {
  res.json(await support.closeForAgent(req.params.id, req.user.uid));
}));

module.exports = router;
