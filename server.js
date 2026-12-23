const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');

const config = require('./src/config');
const {
  db, ensureReady, getGateways, getSmtp, getUsdRate, getCustomSkus, setSetting
} = require('./src/db');
const {
  GPUS, APPS, DURATIONS, PROVIDERS, getGpu, getApp, priceFor, catalogPayload
} = require('./src/catalog');
const { hashPurchaseToken, randomOrderCode, randomPayload } = require('./src/security');
const { sendOrderNotification } = require('./src/mailer');
const { PaymentError, validatePurchase, consumeBazaarPurchase } = require('./src/payments');

const app = express();
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_COOKIE = 'gpu_net_session';
const SESSION_MAX_AGE = 8 * 60 * 60 * 1000;

app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy ? 1 : false);
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      workerSrc: ["'self'"]
    }
  }
}));
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use('/api', rateLimit({
  windowMs: 60 * 1000,
  limit: 180,
  standardHeaders: true,
  legacyHeaders: false
}));

const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
const paymentLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const now = () => new Date().toISOString();
const asyncTimeout = (ms) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
};

function cleanText(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeDigits(value) {
  return String(value || '')
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)));
}

function validCountry(value) {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value) ? value : null;
}

function orderDto(row, includePayload = false) {
  if (!row) return null;
  const divisor = row.currency === 'USD' ? 100 : 1;
  return {
    id: row.id,
    createdAt: row.created_at,
    customerName: row.customer_name,
    serviceName: row.service_name || '',
    email: row.email,
    phone: row.phone,
    countryCode: row.country_code,
    language: row.language,
    currency: row.currency,
    gpuId: row.gpu_id,
    gpuName: row.gpu_name,
    appId: row.app_id,
    appName: row.app_name,
    durationHours: row.duration_hours,
    hourlyAmount: row.hourly_minor / divisor,
    totalAmount: row.total_minor / divisor,
    usdRate: row.usd_rate,
    status: row.status,
    paymentProvider: row.payment_provider,
    adminNote: row.admin_note,
    ...(includePayload ? { developerPayload: row.developer_payload } : {})
  };
}

async function findOrder(id) {
  return db.get('SELECT * FROM orders WHERE id = ?', [cleanText(id, 40)]);
}

function isPrivateIp(ip) {
  const value = String(ip || '').replace('::ffff:', '');
  return value === '::1' || value === 'localhost' || value.startsWith('127.') ||
    value.startsWith('10.') || value.startsWith('192.168.') || value.startsWith('169.254.') ||
    value.startsWith('172.16.') || value.startsWith('172.17.') || value.startsWith('172.18.') ||
    value.startsWith('172.19.') || value.startsWith('172.2') || value.startsWith('172.3');
}

async function localizationFor(req) {
  let country = config.trustProxy ? validCountry(cleanText(req.get('x-country-code') || '', 2).toUpperCase()) : null;
  let source = country ? 'host-header' : 'default';
  const ip = req.ip || req.socket.remoteAddress;
  if (!country && ip && !isPrivateIp(ip) && config.geoIpApiUrl.includes('{ip}')) {
    const url = config.geoIpApiUrl.replace('{ip}', encodeURIComponent(ip));
    const timeout = asyncTimeout(3500);
    try {
      const response = await fetch(url, { signal: timeout.signal, headers: { Accept: 'application/json' } });
      if (response.ok) {
        const data = await response.json();
        country = validCountry(cleanText(data.country_code || data.countryCode || '', 2).toUpperCase());
        if (country) source = 'ip-geolocation';
      }
    } catch (_) {
      // A localization outage must not prevent the catalog or an order from loading.
    } finally {
      timeout.done();
    }
  }
  country = country || config.defaultCountry;
  const isIran = country === 'IR';
  return {
    countryCode: country,
    language: isIran ? 'fa' : 'en',
    currency: isIran ? 'TOMAN' : 'USD',
    usdRate: await getUsdRate(),
    source
  };
}

function issueSession(res, user) {
  const token = jwt.sign({ sub: String(user.id), email: user.email }, config.jwtSecret, { expiresIn: '8h' });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.isProduction,
    maxAge: SESSION_MAX_AGE,
    path: '/'
  });
}

async function requireAdmin(req, res, next) {
  try {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
    const payload = jwt.verify(token, config.jwtSecret);
    const user = await db.get('SELECT id, email FROM admin_users WHERE id = ?', [payload.sub]);
    if (!user) return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
    req.admin = user;
    next();
  } catch (_) {
    return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
  }
}

async function publicGatewaySettings() {
  const gateways = await getGateways();
  return Object.fromEntries(PROVIDERS.map((provider) => {
    const value = gateways[provider] || {};
    return [provider, {
      enabled: config.providers.includes(provider),
      configured: Boolean(value.accessToken || value.publicKey || value.packageName),
      packageName: value.packageName || config.androidPackageName,
      hasAccessToken: Boolean(value.accessToken),
      hasPublicKey: Boolean(value.publicKey),
      hasClientSecret: Boolean(value.clientSecret || value.pishkhanToken)
    }];
  }));
}

async function publicSmtpSettings() {
  const smtp = await getSmtp();
  return {
    host: smtp.host || '',
    port: smtp.port,
    secure: smtp.secure,
    user: smtp.user || '',
    from: smtp.from || '',
    configured: Boolean(smtp.host && smtp.user && smtp.pass)
  };
}

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'GPU Net', time: now() }));

app.get('/api/bootstrap', asyncRoute(async (req, res) => {
  res.json({
    app: { name: 'GPU Net', packageName: config.androidPackageName },
    catalog: catalogPayload(await getCustomSkus(), config.providers),
    localization: await localizationFor(req),
    paymentSimulation: config.allowPaymentSimulation,
    serverTime: now()
  });
}));

app.post('/api/orders', orderLimiter, asyncRoute(async (req, res) => {
  const body = req.body || {};
  const name = cleanText(body.name, 100);
  const email = cleanText(body.email, 160).toLowerCase();
  const phone = normalizeDigits(cleanText(body.phone, 30));
  const gpu = getGpu(cleanText(body.gpuId, 40));
  const readyApp = getApp(cleanText(body.appId, 40));
  const duration = Number(body.duration);
  const currency = body.currency === 'USD' ? 'USD' : body.currency === 'TOMAN' ? 'TOMAN' : null;
  const language = body.language === 'en' ? 'en' : 'fa';
  const provider = cleanText(body.paymentProvider, 30).toLowerCase() || config.defaultPaymentProvider || config.providers[0];
  if (name.length < 3) return res.status(400).json({ error: 'Name must contain at least 3 characters', code: 'INVALID_NAME' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email', code: 'INVALID_EMAIL' });
  if (!/^\+?[0-9][0-9\s-]{6,19}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number', code: 'INVALID_PHONE' });
  if (!gpu || !readyApp || !DURATIONS.includes(duration) || !currency) {
    return res.status(400).json({ error: 'Invalid GPU, application, duration or currency', code: 'INVALID_PRODUCT' });
  }
  if (!config.providers.includes(provider)) {
    return res.status(403).json({ error: 'This payment provider is not enabled', code: 'PROVIDER_DISABLED' });
  }

  const localization = await localizationFor(req);
  const usdRate = await getUsdRate();
  let hourly;
  let total;
  try {
    hourly = priceFor(gpu, 1, currency, usdRate);
    total = priceFor(gpu, duration, currency, usdRate);
  } catch (error) {
    return res.status(400).json({ error: error.message, code: error.message });
  }

  let id;
  do { id = randomOrderCode(); } while (await findOrder(id));
  const timestamp = now();
  const developerPayload = randomPayload();
  const row = {
    id, created_at: timestamp, updated_at: timestamp,
    customer_name: name, email, phone, service_name: cleanText(body.service, 160),
    country_code: localization.countryCode, language, currency,
    gpu_id: gpu.id, gpu_name: gpu.name, app_id: readyApp.id, app_name: readyApp.name,
    duration_hours: duration, hourly_minor: hourly.minor, total_minor: total.minor,
    usd_rate: currency === 'USD' ? usdRate : null,
    status: 'pending', payment_provider: provider, developer_payload: developerPayload,
    purchase_token_hash: null, admin_note: ''
  };
  await db.run(`
    INSERT INTO orders (
      id, created_at, updated_at, customer_name, email, phone, service_name, country_code, language, currency,
      gpu_id, gpu_name, app_id, app_name, duration_hours, hourly_minor, total_minor, usd_rate,
      status, payment_provider, developer_payload, purchase_token_hash, admin_note
    ) VALUES (@id, @created_at, @updated_at, @customer_name, @email, @phone, @service_name, @country_code, @language, @currency,
      @gpu_id, @gpu_name, @app_id, @app_name, @duration_hours, @hourly_minor, @total_minor, @usd_rate,
      @status, @payment_provider, @developer_payload, @purchase_token_hash, @admin_note)
  `, row);

  let emailSent = false;
  let emailError = null;
  try {
    const result = await sendOrderNotification(row);
    emailSent = result.sent;
    emailError = result.reason || null;
  } catch (_) {
    emailError = 'EMAIL_SEND_FAILED';
  }
  res.status(201).json({ order: orderDto(row, true), emailSent, emailError });
}));

app.get('/api/orders/:id/status', asyncRoute(async (req, res) => {
  const order = await findOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
  res.json({ id: order.id, status: order.status, updatedAt: order.updated_at });
}));

app.post('/api/payments/verify', paymentLimiter, asyncRoute(async (req, res) => {
  const body = req.body || {};
  const order = await findOrder(body.orderId);
  if (!order) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
  const token = cleanText(body.purchaseToken || body.token, 2048);
  if (!token) return res.status(400).json({ error: 'Purchase token is required', code: 'INVALID_PURCHASE' });
  const tokenHash = hashPurchaseToken(token, config.credentialsSecret);
  const existing = await db.get('SELECT * FROM purchase_receipts WHERE purchase_token_hash = ?', [tokenHash]);
  if (existing) {
    if (existing.order_id === order.id && existing.provider === body.provider) {
      return res.json({ ok: true, duplicate: true, order: orderDto(await findOrder(order.id)) });
    }
    return res.status(409).json({ error: 'Purchase token was already used', code: 'TOKEN_REUSED' });
  }

  const receipt = await validatePurchase(order, body);
  const timestamp = now();
  await db.transaction(async (tx) => {
    await tx.run(`
      INSERT INTO purchase_receipts(order_id, provider, purchase_token_hash, receipt_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `, [order.id, receipt.provider, tokenHash, JSON.stringify(receipt), timestamp]);
    await tx.run(`
      UPDATE orders SET status='paid', updated_at=?, payment_provider=?, purchase_token_hash=? WHERE id=?
    `, [timestamp, receipt.provider, tokenHash, order.id]);
  });
  const updated = await findOrder(order.id);
  try { await sendOrderNotification(updated); } catch (_) { /* order remains paid; notification can be retried by admin */ }
  res.json({ ok: true, duplicate: false, order: orderDto(updated), receipt });
}));

app.post('/api/payments/simulate', paymentLimiter, asyncRoute(async (req, res) => {
  if (!config.allowPaymentSimulation || config.isProduction) {
    return res.status(403).json({ error: 'Simulation is disabled', code: 'SIMULATION_DISABLED' });
  }
  const order = await findOrder(req.body?.orderId);
  if (!order) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
  const timestamp = now();
  const tokenHash = hashPurchaseToken(`simulation:${order.id}:${timestamp}`, config.credentialsSecret);
  await db.run("UPDATE orders SET status='paid', updated_at=?, payment_provider='simulation', purchase_token_hash=? WHERE id=?",
    [timestamp, tokenHash, order.id]);
  const updated = await findOrder(order.id);
  try { await sendOrderNotification(updated); } catch (_) {}
  res.json({ ok: true, simulation: true, order: orderDto(updated) });
}));

app.post('/api/payments/consume', paymentLimiter, asyncRoute(async (req, res) => {
  const body = req.body || {};
  const order = await findOrder(body.orderId);
  if (!order) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
  if (order.status !== 'paid' && order.status !== 'processing' && order.status !== 'completed') {
    return res.status(409).json({ error: 'Order is not paid', code: 'ORDER_NOT_PAID' });
  }
  if (body.provider === 'bazaar') {
    const result = await consumeBazaarPurchase(order, body);
    return res.json(result);
  }
  return res.status(409).json({
    error: 'Consume this purchase with the official native billing SDK after server validation',
    code: 'NATIVE_CONSUME_REQUIRED',
    provider: body.provider
  });
}));

app.post('/api/admin/login', loginLimiter, asyncRoute(async (req, res) => {
  const email = cleanText(req.body?.email, 160).toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const user = await db.get('SELECT * FROM admin_users WHERE email = ?', [email]);
  if (!user) return res.status(503).json({ error: 'Admin is not bootstrapped. Set ADMIN_PASSWORD and restart.', code: 'ADMIN_NOT_BOOTSTRAPPED' });
  if (!bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
  }
  issueSession(res, user);
  res.json({ ok: true, email: user.email });
}));

app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ email: req.admin.email }));
app.post('/api/admin/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', secure: config.isProduction, path: '/' });
  res.json({ ok: true });
});

app.get('/api/admin/orders', requireAdmin, asyncRoute(async (req, res) => {
  const search = cleanText(req.query.search, 100);
  const status = cleanText(req.query.status, 30);
  const clauses = [];
  const params = {};
  if (search) {
    clauses.push('(id LIKE @search OR customer_name LIKE @search OR email LIKE @search OR phone LIKE @search)');
    params.search = `%${search}%`;
  }
  if (['pending', 'paid', 'processing', 'completed', 'cancelled', 'refunded'].includes(status)) {
    clauses.push('status = @status');
    params.status = status;
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = await db.all(`SELECT * FROM orders ${where} ORDER BY created_at DESC LIMIT 200`, params);
  const orders = rows.map((row) => orderDto(row, true));
  const stats = (await db.all('SELECT status, COUNT(*) AS count FROM orders GROUP BY status'))
    .map((row) => ({ ...row, count: Number(row.count) }));
  res.json({ orders, stats });
}));

app.patch('/api/admin/orders/:id', requireAdmin, asyncRoute(async (req, res) => {
  const order = await findOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
  const allowed = ['pending', 'paid', 'processing', 'completed', 'cancelled', 'refunded'];
  const status = cleanText(req.body?.status, 30);
  if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status', code: 'INVALID_STATUS' });
  const note = cleanText(req.body?.note, 1000);
  await db.run('UPDATE orders SET status=?, admin_note=?, updated_at=? WHERE id=?', [status, note, now(), order.id]);
  res.json({ order: orderDto(await findOrder(order.id), true) });
}));

app.get('/api/admin/settings', requireAdmin, asyncRoute(async (req, res) => {
  res.json({
    usdRate: await getUsdRate(),
    gateways: await publicGatewaySettings(),
    smtp: await publicSmtpSettings(),
    packageName: config.androidPackageName,
    adminEmail: config.adminEmail
  });
}));

app.put('/api/admin/settings', requireAdmin, asyncRoute(async (req, res) => {
  const body = req.body || {};
  if (body.usdRate !== undefined && body.usdRate !== null && body.usdRate !== '') {
    const rate = Number(body.usdRate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1000000000) {
      return res.status(400).json({ error: 'Invalid USD to Toman rate', code: 'INVALID_RATE' });
    }
    await setSetting('usd_rate', String(rate), false);
  } else if (body.usdRate === null || body.usdRate === '') {
    await setSetting('usd_rate', '0', false);
  }

  const existingGateways = await getGateways();
  const gatewayFields = ['accessToken', 'clientId', 'clientSecret', 'refreshToken', 'packageName', 'publicKey', 'pishkhanToken'];
  for (const provider of PROVIDERS) {
    const incoming = body.gateways?.[provider] || {};
    const merged = { ...(existingGateways[provider] || {}) };
    for (const field of gatewayFields) {
      if (typeof incoming[field] === 'string' && incoming[field].trim()) merged[field] = incoming[field].trim();
    }
    existingGateways[provider] = merged;
  }
  await setSetting('gateways', existingGateways, true);

  const existingSmtp = await getSmtp();
  const smtpFields = ['host', 'port', 'secure', 'user', 'pass', 'from'];
  const incomingSmtp = body.smtp || {};
  for (const field of smtpFields) {
    if (field === 'secure') {
      if (typeof incomingSmtp.secure === 'boolean') existingSmtp.secure = incomingSmtp.secure;
    } else if (field === 'port') {
      const port = Number(incomingSmtp.port);
      if (Number.isInteger(port) && port > 0 && port < 65536) existingSmtp.port = port;
    } else if (typeof incomingSmtp[field] === 'string' && incomingSmtp[field].trim()) {
      existingSmtp[field] = incomingSmtp[field].trim();
    }
  }
  await setSetting('smtp', existingSmtp, true);
  res.json({
    ok: true,
    usdRate: await getUsdRate(),
    gateways: await publicGatewaySettings(),
    smtp: await publicSmtpSettings()
  });
}));

app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(css|js|svg|png)$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=3600');
  }
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'API route not found', code: 'NOT_FOUND' }));
app.get('*', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof PaymentError) return res.status(error.status).json({ error: error.message, code: error.code });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON', code: 'INVALID_JSON' });
  console.error('Request error:', error.message);
  res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
});

if (require.main === module) {
  const start = async () => {
    // Initialize before listening so Render reports database/configuration
    // failures during deployment instead of on the first API request.
    await ensureReady();
    const server = app.listen(config.port, config.host, () => {
      console.log(`GPU Net listening on http://${config.host}:${config.port}`);
      console.log(`Admin panel: http://${config.host}:${config.port}/admin.html`);
    });
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      server.close(async () => {
        await db.close();
        process.exit(0);
      });
      // Do not let an open keep-alive connection prevent shutdown forever.
      setTimeout(() => process.exit(1), 10000).unref();
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  };
  start().catch((error) => {
    console.error(`GPU Net failed to start: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { app, db };
