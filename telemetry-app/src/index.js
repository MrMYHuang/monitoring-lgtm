import express from 'express';
import otelApi from '@opentelemetry/api';
const { trace, metrics, context, diag, DiagLogLevel, DiagConsoleLogger } = otelApi;
import { OTelNodeInstrumentations } from './otel.js';

// Start OpenTelemetry SDK — bootstraps tracing, metrics, and logs exporters
const otel = new OTelNodeInstrumentations();
await otel.start();
logSilent('info', 'OTEL SDK started — traces → Tempo, metrics → Prometheus (OTLP), logs → Loki');

// Enable OpenTelemetry debugging (remove in production)
// diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);

const tracer = trace.getTracer('telemetry-demo', '1.0.0');
const meter = metrics.getMeter('telemetry-demo', '1.0.0');

// Helper: OTel-aware structured logging → Loki
async function log(level, msg, attrs = {}) {
  await otel.emitLog(level.toUpperCase(), msg, attrs);
}

function logSilent(level, msg) {
  console.log(`[${level.toUpperCase()}] ${msg}`);
}

// ── Custom Metrics ──
const requestCounter = meter.createCounter('http_requests_total', {
  description: 'Total HTTP requests',
});

const requestDurationHistogram = meter.createHistogram('http_request_duration_ms', {
  description: 'HTTP request duration in milliseconds',
});

const activeUsersGauge = meter.createUpDownCounter('active_users', {
  description: 'Number of active users',
});

// ── Express App ──
const app = express();
const PORT = process.env.PORT || 3001;

// ── Logging middleware (structured JSON to stdout for Loki) ──
app.use((req, res, next) => {
  const start = Date.now();

  // Log with OTel span context
  const span = trace.getActiveSpan();

  const logEntry = {
    level: 'info',
    msg: `${req.method} ${req.path}`,
    method: req.method,
    path: req.path,
    url: req.originalUrl,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    traceId: span?.spanContext().traceId,
    spanId: span?.spanContext().spanId,
  };

  log('info', JSON.stringify(logEntry));

  // Capture response
  res.on('finish', () => {
    const duration = Date.now() - start;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

    const responseLog = {
      level,
      msg: `${req.method} ${req.path} ${res.statusCode}`,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: duration,
      traceId: trace.getActiveSpan()?.spanContext().traceId,
      spanId: trace.getActiveSpan()?.spanContext().spanId,
    };

    log(level, JSON.stringify(responseLog));
  });

  next();
});

// ── Request tracing middleware ──
app.use((req, res, next) => {
  const span = tracer.startSpan(`HTTP ${req.method}`, {
    attributes: {
      'http.method': req.method,
      'http.target': req.path,
      'http.url': req.originalUrl,
    },
  });

  // Bind context so child spans work
  const ctx = trace.setSpan(context.active(), span);

  context.with(ctx, () => {
    res.on('finish', () => {
      span.setAttribute('http.status_code', res.statusCode);
      if (res.statusCode >= 500) {
        span.setStatus({ code: 1, message: 'Internal Server Error' });
        span.recordException({ message: `HTTP ${res.statusCode}`, name: 'http.error' });
      }
      span.end();
    });

    next();
  });
});

// ── Routes ──

// GET / — Health check
app.get('/', (req, res) => {
  tracer.startSpan('health-check').end();
  res.json({
    status: 'healthy',
    service: 'telemetry-demo',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// GET /api/users — Simulate user operations with custom metrics
app.get('/api/users', async (req, res) => {
  const span = tracer.startSpan('get-users');
  const ctx = trace.setSpan(context.active(), span);

  await context.with(ctx, async () => {
    // Simulate DB query
    await sleep(50 + Math.random() * 100);

    const users = [
      { id: 1, name: 'Alice', email: 'alice@example.com' },
      { id: 2, name: 'Bob', email: 'bob@example.com' },
      { id: 3, name: 'Charlie', email: 'charlie@example.com' },
    ];

    span.setAttribute('db.operation', 'query');
    span.setAttribute('db.rows_returned', users.length);

    activeUsersGauge.add(users.length);

    requestCounter.add(1, { endpoint: '/api/users' });

    res.json({ users });
    span.end();
  });
});

// GET /api/users/:id — Fetch single user with sub-span
app.get('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  const span = tracer.startSpan('get-user-by-id');

  // Add a child span for validation
  const validateSpan = tracer.startSpan('validate-user-id');
  await sleep(5);
  validateSpan.setAttribute('user.id', id);
  validateSpan.end();

  // Simulate DB lookup
  await sleep(30 + Math.random() * 50);

  span.setAttribute('db.operation', 'lookup');
  span.setAttribute('db.collection', 'users');

  const user = { id: Number(id), name: 'Alice', email: 'alice@example.com' };
  requestCounter.add(1, { endpoint: '/api/users/:id' });

  res.json({ user });
  span.end();
});

// POST /api/orders — Simulate a complex workflow with multiple spans
app.post('/api/orders', async (req, res) => {
  const span = tracer.startSpan('create-order');

  await context.with(trace.setSpan(context.active(), span), async () => {
    const { items = [] } = req.body;

    // Step 1: Validate order
    span.addEvent('order-validation-start');
    await sleep(10);
    span.addEvent('order-validation-complete');

    // Step 2: Process payment (simulated external service call)
    const paymentSpan = tracer.startSpan('process-payment');
    await sleep(40 + Math.random() * 60);
    paymentSpan.setAttribute('payment.provider', 'stripe-simulated');
    paymentSpan.addEvent('payment-processed', { amount: items.length * 29.99 });
    paymentSpan.end();

    // Step 3: Update inventory
    const inventorySpan = tracer.startSpan('update-inventory');
    await sleep(20 + Math.random() * 30);
    inventorySpan.setAttribute('items_updated', items.length);
    inventorySpan.addEvent('inventory-updated');
    inventorySpan.end();

    // Step 4: Send notification
    const notificationSpan = tracer.startSpan('send-notification');
    await sleep(15);
    notificationSpan.addEvent('notification-sent');
    notificationSpan.end();

    const order = {
      orderId: `ORD-${Date.now()}`,
      items: items.length || 1,
      total: (items.length || 1) * 29.99,
      status: 'confirmed',
    };

    requestCounter.add(1, { endpoint: '/api/orders' });

    res.status(201).json({ order });
    span.end();
  });
});

// GET /error — Simulate an error with exception recording
app.get('/error', async (req, res) => {
  const span = tracer.startSpan('error-endpoint');
  try {
    throw new Error('Simulated error for demo purposes');
  } catch (err) {
    span.recordException(err);
    span.setStatus({ code: 1, message: 'Error' });
    span.end();

    log('error', JSON.stringify({
      level: 'error',
      msg: err.message,
      stack: err.stack,
      traceId: trace.getSpan(context.active())?.spanContext().traceId,
    }));

    return res.status(500).json({ error: err.message });
  }
});

// GET /sleep/:ms — Simulate a slow operation
app.get('/sleep/:ms', async (req, res) => {
  const ms = Number(req.params.ms) || 100;
  const span = tracer.startSpan('slow-operation');

  await sleep(ms);

  span.setAttribute('sleep.ms', ms);
  span.end();

  requestCounter.add(1, { endpoint: '/sleep' });

  res.json({ slept_ms: ms });
});

// ── Metrics endpoint for Prometheus scrape (optional, OTLP preferred) ──
/*
app.get('/metrics', async (req, res) => {
  try {
    const registry = metrics.getMeterProvider().getMeter('telemetry-demo').getActiveLogger;
    // Use OTel SDK to collect metrics
    //const registry = await metrics.getMeterProvider();
    res.set('Content-Type', 'text/plain');
    res.send('Use OTLP exporter to Prometheus (recommended)');
  } catch {
    res.status(500).send('Metrics error');
  }
});
*/

// ── Graceful shutdown ──
process.on('SIGTERM', () => {
  logSilent('info', '[App] SIGTERM received, shutting down...');
  process.exit(0);
});

process.on('SIGINT', () => {
  logSilent('info', '[App] SIGINT received, shutting down...');
  process.exit(0);
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Start ──
app.listen(PORT, '0.0.0.0', () => {
  logSilent('info', `\n[App] Listening on http://0.0.0.0:${PORT}`);
  logSilent('info', `[App] OpenTelemetry traces → Tempo (OTLP)`);
  logSilent('info', `[App] OpenTelemetry metrics → Prometheus (OTLP)`);
  logSilent('info', `[App] Logs → Loki (OTLP via stdout)`);
  logSilent('info', `\n[App] Try: curl http://localhost:${PORT}/`);
  logSilent('info', `[App] Try: curl http://localhost:${PORT}/api/users`);
  logSilent('info', `[App] Try: curl -X POST http://localhost:${PORT}/api/orders`);
  logSilent('info', `[App] Try: curl http://localhost:${PORT}/error`);
  logSilent('info', `[App] Try: curl http://localhost:${PORT}/sleep/500`);
});
