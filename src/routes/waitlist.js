const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { collection } = require('../services/mongo');
const { sendMail } = require('../services/mailer');
const { asyncHandler } = require('../middleware');
const { validationFailed, AppError } = require('../models/errors');

// Public waitlist signup for the landing page. The admin listing lives in
// routes/admin/waitlist.js and reads the same collection.

const signupLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { status: 'error', code: 'RATE_LIMITED', msg: 'Too many attempts. Please try again later.' },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const confirmationHtml = `
  <div style="font-family: Inter, sans-serif; max-width: 520px; margin: 0 auto; padding: 40px 24px; background: #f9fafb;">
    <div style="background: #0a0a0a; border-radius: 20px; padding: 40px; text-align: center;">
      <h1 style="color: #c8f55a; font-size: 28px; font-weight: 900; margin: 0 0 12px;">You're in! 🎉</h1>
      <p style="color: #e5e7eb; font-size: 16px; line-height: 1.6; margin: 0 0 24px;">
        Thanks for joining the Swiftza early access waitlist. We'll be in touch as soon as we're ready to let you in.
      </p>
      <p style="color: #9ca3af; font-size: 13px; margin: 0;">
        Pay for it. Just tell Swiftza.
      </p>
    </div>
  </div>
`;

router.post(
  '/waitlist',
  signupLimit,
  asyncHandler(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      throw validationFailed('Valid email address is required');
    }

    const coll = collection('waitlist');
    // Case-insensitive so older mixed-case entries still count as duplicates.
    const existing = await coll.findOne({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });
    if (existing) {
      throw new AppError('ALREADY_ON_WAITLIST', 'Email already on waitlist', 409);
    }

    await coll.insertOne({ email, joinedAt: new Date() });
    const position = await coll.countDocuments();

    // Awaited (not fire-and-forget) so serverless runtimes don't freeze the
    // send; sendMail never throws.
    await sendMail({ to: email, subject: "You're on the Swiftza waitlist!", html: confirmationHtml });

    res.status(201).json({ success: true, position });
  })
);

module.exports = router;
