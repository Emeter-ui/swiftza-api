const { collection } = require('../services/mongo');
const firebaseAdmin = require('../services/firebase-admin');
const audit = require('./audit');
const logger = require('../services/logger');
const { AppError } = require('./errors');

// Collections keyed or filtered by the account's uid that hold personal data
// with no record-keeping value. TRANSACTIONS, WALLETTRANSACTIONS and the order
// collections are kept: they are the financial record of what was bought and
// paid, which must be retained after the account goes. The privacy policy says
// so.
const PERSONAL = [
  ['USERPINS', (uid) => ({ _id: uid })],
  ['NOTIFICATIONREADS', (uid) => ({ _id: uid })],
  ['USERNOTIFICATIONS', (uid) => ({ uid })],
  ['AILOGS', (uid) => ({ uid })],
  ['SUPPORTCHATS', (uid) => ({ uid })],
  ['SUPPORTMESSAGES', (uid) => ({ uid })],
];

// Google Play requires an in-app way to delete an account. Money cannot be
// left behind in a deleted wallet, so a non-zero balance blocks deletion until
// the user spends it or asks support for a refund.
async function deleteAccount(uid) {
  const id = String(uid);
  const user = await collection('USERS').findOne({ _id: id });
  if (!user) throw new AppError('NOT_FOUND', 'Account not found', 404);

  const balance = Number(user.balance) || 0;
  if (balance > 0) {
    throw new AppError(
      'BALANCE_NOT_EMPTY',
      `Your wallet still has ₦${balance.toLocaleString('en-NG')}. Spend it or contact support for a refund before deleting your account.`,
      409
    );
  }
  if (user.account === 'ADMIN') {
    throw new AppError('FORBIDDEN', 'Administrator accounts cannot be deleted from the app', 403);
  }

  // Sign-in goes first: if it fails nothing else has changed, and once it
  // succeeds the person can no longer log in even if a later step fails.
  try {
    await firebaseAdmin.getAdminAuth().deleteUser(id);
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
  }

  await Promise.all(PERSONAL.map(([name, filter]) => collection(name).deleteMany(filter(id))));
  await collection('USERS').deleteOne({ _id: id });
  await audit.record({ action: 'ACCOUNT_DELETED', targetUid: id, details: { by: 'self' } });
  logger.info({ uid: id }, 'account deleted by its owner');
}

module.exports = { deleteAccount };
