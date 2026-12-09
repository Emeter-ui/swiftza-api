const nodemailer = require('nodemailer');
const config = require('../config/env');
const logger = require('./logger');

let transporter = null;

function getTransporter() {
  const user = config.optional('GMAIL_USER', '');
  const pass = config.optional('GMAIL_APP_PASSWORD', '');
  if (!user || !pass) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  }
  return transporter;
}

// Best effort: a missing config or a failed send is logged, never thrown, so
// the caller's request still succeeds.
async function sendMail({ to, subject, html }) {
  const t = getTransporter();
  if (!t) {
    logger.warn({ to }, '[mailer] GMAIL_USER / GMAIL_APP_PASSWORD not set; email skipped');
    return false;
  }
  try {
    await t.sendMail({ from: `Swiftza <${config.optional('GMAIL_USER', '')}>`, to, subject, html });
    return true;
  } catch (err) {
    logger.error({ to, err: err.message }, '[mailer] send failed');
    return false;
  }
}

module.exports = { sendMail };
