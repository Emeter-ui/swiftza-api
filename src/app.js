const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const Sentry = require('@sentry/node');

const config = require('./config/env');
const logger = require('./services/logger');
const { notFound, errorHandler, authed, requireAdmin } = require('./middleware');
const { loginLimiter, signupLimiter, authLimiter } = require('./middleware/rateLimit');

const signupRoute = require('./routes/signup');
const loginRoute = require('./routes/login');
const userDataRoute = require('./routes/userData');
const fundRoute = require('./routes/fundwallet');
const airtimeRoute = require('./routes/buyairtime');
const dataRoute = require('./routes/buydata');
const buyepinRoute = require('./routes/BuyEpin');
const wenbookRoute = require('./routes/wenbook');
const atcRoute = require('./routes/atoc');
const setupRoute = require('./routes/setup');
const cablesRoute = require('./routes/cables');
const authRoute = require('./routes/auth');
const electricRoute = require('./routes/electricity');
const bettingRoute = require('./routes/betting');
const promoRoute = require('./routes/promo');
const storeRoute = require('./routes/store');
const catalogRoute = require('./routes/catalog');
const ledgersRoute = require('./routes/ledgers');
const purchasesRoute = require('./routes/purchases');
const ordersRoute = require('./routes/orders');
const walletRoute = require('./routes/wallet');
const profileRoute = require('./routes/profile');
const adminCatalogRoute = require('./routes/admin/catalog');
const adminStatsRoute = require('./routes/admin/stats');
const adminUsersRoute = require('./routes/admin/users');
const adminTransactionsRoute = require('./routes/admin/transactions');
const adminProvidersRoute = require('./routes/admin/providers');
const adminRequeryRoute = require('./routes/admin/requery');
const adminAtcOrdersRoute = require('./routes/admin/atc-orders');
const adminProviderCatalogRoute = require('./routes/admin/provider-catalog');
const adminEarningsRoute = require('./routes/admin/earnings');
const adminImportRoute = require('./routes/admin/import');
const adminFundingRoute = require('./routes/admin/funding');
const adminWaitlistRoute = require('./routes/admin/waitlist');
const adminFeesRoute = require('./routes/admin/fees');
const adminAiRoute = require('./routes/admin/ai');
const aiRoute = require('./routes/ai');
const cronRoute = require('./routes/cron');
const notificationsRoute = require('./routes/notifications');
const supportRoute = require('./routes/support');
const adminSupportRoute = require('./routes/admin/support');
const pinRoute = require('./routes/pin');
const { requirePin } = require('./middleware/pin');
const otpRoute  = require('./routes/otp');
const guestRoute = require('./routes/guest');
const referralsRoute = require('./routes/referrals');
const waitlistRoute = require('./routes/waitlist');
const adminReferralsRoute = require('./routes/admin/referrals');
const adminGuestOrdersRoute = require('./routes/admin/guest-orders');

if (config.optional('SENTRY_DSN', '')) {
  Sentry.init({ dsn: config.optional('SENTRY_DSN', ''), environment: config.nodeEnv });
}

const app = express();

// Railway (and most PaaS platforms) sit behind a load balancer that sets
// X-Forwarded-For. Without this, express-rate-limit can't identify clients.
app.set('trust proxy', 1);

// Request logging
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => logger.info({ method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - start }));
  next();
});

app.use(
  cors(
    config.corsOrigins.length ? { origin: config.corsOrigins } : undefined
  )
);

// The Paystack webhook needs the unparsed body to verify its signature, so it
// is mounted before the JSON parser.
app.use('/wenbook', express.raw({ type: '*/*' }), wenbookRoute);

// Voice notes are the one JSON body larger than 100 KB (base64 audio, capped
// at 1 MB decoded inside the route). Parsed here so the global limit below
// leaves the already-parsed body alone.
app.use('/ai/transcribe', express.json({ limit: '1500kb' }));

app.use(bodyParser.json({ limit: '100kb' }));

app.get('/', (req, res) => {
  res.json({ message: 'Swiftza API is working' });
});

// Public: credentials are the entry point, and the installer runs before any
// account exists. /wenbook is mounted above and authenticates by HMAC instead.
app.use('/signup', signupLimiter, signupRoute);
app.use('/login',  loginLimiter,  loginRoute);
app.use('/otp',    authLimiter,   otpRoute);
app.use('/setup', setupRoute);
app.use('/cron', cronRoute);

// Anything that spends money or reads a profile. `authed` also rewrites
// req.body.uid from the session, so the caller cannot act as another user.
app.use('/userData', authed, userDataRoute);
app.use('/electricity', authed, electricRoute);
app.use('/betting', authed, bettingRoute);
app.use('/promo', authed, promoRoute);
app.use('/buyepin', authed, requirePin, buyepinRoute);
app.use('/fundwallet', authed, fundRoute);
app.use('/airtime', authed, requirePin, airtimeRoute);
app.use('/data', authed, requirePin, dataRoute);
app.use('/cables', authed, cablesRoute);
app.use('/atc', authed, atcRoute);

// Mixed — these mount their own per-endpoint guards.
app.use('/store', storeRoute);
app.use('/auth', authLimiter, authRoute);

// --- New customer contract (samzeenuxt). Runs alongside the legacy routes
// above until samzeedatas is retired, then those are deleted.
app.use('/catalog', catalogRoute);
app.use('/', ledgersRoute);
app.use('/', purchasesRoute);
app.use('/', ordersRoute);
app.use('/', walletRoute);
app.use('/', profileRoute);
app.use('/', aiRoute);
// Guest quick buy: public, rate limited per address inside the router.
app.use('/', guestRoute);
// Landing page waitlist signup: public, rate limited inside the router.
app.use('/', waitlistRoute);
app.use('/', referralsRoute);
app.use('/', pinRoute);
app.use('/', notificationsRoute);
app.use('/', supportRoute);

// --- Admin. requireAdmin re-reads the role from the database rather than
// trusting the JWT claim, so revoking an admin takes effect immediately.
app.use('/admin', requireAdmin, adminCatalogRoute);
app.use('/admin', requireAdmin, adminStatsRoute);
app.use('/admin', requireAdmin, adminUsersRoute);
app.use('/admin', requireAdmin, adminTransactionsRoute);
app.use('/admin', requireAdmin, adminProvidersRoute);
app.use('/admin', requireAdmin, adminRequeryRoute);
app.use('/admin', requireAdmin, adminAtcOrdersRoute);
app.use('/admin', requireAdmin, adminProviderCatalogRoute);
app.use('/admin', requireAdmin, adminEarningsRoute);
app.use('/admin', requireAdmin, adminImportRoute);
app.use('/admin', requireAdmin, adminWaitlistRoute);
app.use('/admin', requireAdmin, adminFeesRoute);
app.use('/admin', requireAdmin, adminAiRoute);
app.use('/admin', requireAdmin, adminSupportRoute);
app.use('/admin', requireAdmin, adminGuestOrdersRoute);
app.use('/admin', requireAdmin, adminReferralsRoute);
app.use('/admin', requireAdmin, adminFundingRoute);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
