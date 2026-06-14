import express, { Request, Response } from 'express';
import {
  trace,
  metrics,
  context,
} from '@opentelemetry/api';
import { logs, AnyValueMap } from '@opentelemetry/api-logs';
import type { Span } from '@opentelemetry/api';

import { OTelNodeInstrumentations } from './otel.js';
import type {
  LogEntry,
  HealthResponse,
  User,
  UsersResponse,
  UserByIdResponse,
  Order,
  OrderResponse,
  ErrorResponse,
  SleepResponse,
  SeverityLevel,
} from './types.js';

// ── Initialize OpenTelemetry ──
const otel = new OTelNodeInstrumentations();
await otel.start();

// Register shutdown handler for graceful OTel SDK shutdown
process.on('SIGTERM', async () => {
  logSilent('info', '[App] SIGTERM received, shutting down...');
  await otel.shutdown();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logSilent('info', '[App] SIGINT received, shutting down...');
  await otel.shutdown();
  process.exit(0);
});

const tracer = trace.getTracer('telemetry-demo', '1.0.0');
const meter = metrics.getMeter('telemetry-demo', '1.0.0');
const logger = logs.getLogger('telemetry-demo', '1.0.0');

// ── Severity number mapping (OTel specification) ──
const SEVERITY_NUMBERS: Record<SeverityLevel, number> = {
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
};

// ── OTel-aware structured logging → Loki ──
function log(level: SeverityLevel, msg: LogEntry | string, attrs: AnyValueMap = {}): void {
  const parsedBody = typeof msg === 'string'
    ? (() => {
        try {
          return JSON.parse(msg);
        } catch {
          return msg;
        }
      })()
    : msg;

  const bodyString = typeof parsedBody === 'object'
    ? JSON.stringify(parsedBody)
    : String(parsedBody);

  logger.emit({
    severityNumber: SEVERITY_NUMBERS[level] ?? 9,
    severityText: level.toUpperCase(),
    body: bodyString,
    attributes: attrs,
  });
}

function logSilent(level: string, msg: string): void {
  console.log(`[${level.toUpperCase()}] ${msg}`);
}

// ── Helpers ──
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
const PORT: number = Number(process.env.PORT) || 3001;

// ── Logging middleware (structured JSON to stdout for Loki) ──
app.use((req: Request, res: Response, next: express.NextFunction): void => {
  const start: number = Date.now();
  const span: Span | undefined = trace.getActiveSpan();

  const logEntry: LogEntry = {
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

  log('info', logEntry);

  res.on('finish', () => {
    const duration: number = Date.now() - start;
    const level: SeverityLevel = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

    const responseLog: LogEntry = {
      level,
      msg: `${req.method} ${req.path} ${res.statusCode}`,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: duration,
      traceId: trace.getActiveSpan()?.spanContext().traceId,
      spanId: trace.getActiveSpan()?.spanContext().spanId,
    };

    log(level, responseLog);
  });

  next();
});

// ── Request tracing middleware ──
app.use((req: Request, res: Response, next: express.NextFunction): void => {
  const span: Span = tracer.startSpan(`HTTP ${req.method}`, {
    attributes: {
      'http.method': req.method,
      'http.target': req.path,
      'http.url': req.originalUrl,
    },
  });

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
app.get('/', (_req: Request, res: Response): void => {
  tracer.startSpan('health-check').end();

  const response: HealthResponse = {
    status: 'healthy',
    service: 'telemetry-demo',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  };
  res.json(response);
});

// GET /api/users — Simulate user operations with custom metrics
app.get('/api/users', async (req: Request, res: Response): Promise<void> => {
  const span: Span = tracer.startSpan('get-users');
  const ctx = trace.setSpan(context.active(), span);

  try {
    await context.with(ctx, async () => {
      await sleep(50 + Math.random() * 100);

      const users: User[] = [
        { id: 1, name: 'Alice', email: 'alice@example.com' },
        { id: 2, name: 'Bob', email: 'bob@example.com' },
        { id: 3, name: 'Charlie', email: 'charlie@example.com' },
      ];

      span.setAttribute('db.operation', 'query');
      span.setAttribute('db.rows_returned', users.length);
      activeUsersGauge.add(users.length);
      requestCounter.add(1, { endpoint: '/api/users' });

      const response: UsersResponse = { users };
      res.json(response);
    });
  } finally {
    span.end();
  }
});

// GET /api/users/:id — Fetch single user with sub-span
app.get('/api/users/:id', async (req: Request, res: Response): Promise<void> => {
  const id: string = String(req.params.id);
  const span: Span = tracer.startSpan('get-user-by-id');

  try {
    // Validate user ID
    const validateSpan: Span = tracer.startSpan('validate-user-id');
    await sleep(5);
    validateSpan.setAttribute('user.id', id);
    validateSpan.end();

    // Simulate DB lookup
    await sleep(30 + Math.random() * 50);

    span.setAttribute('db.operation', 'lookup');
    span.setAttribute('db.collection', 'users');

    const user: User = { id: Number(id), name: 'Alice', email: 'alice@example.com' };
    requestCounter.add(1, { endpoint: '/api/users/:id' });

    const response: UserByIdResponse = { user };
    res.json(response);
  } finally {
    span.end();
  }
});

// POST /api/orders — Simulate a complex workflow with multiple spans
app.post('/api/orders', async (req: Request, res: Response): Promise<void> => {
  const span: Span = tracer.startSpan('create-order');

  try {
    await context.with(trace.setSpan(context.active(), span), async () => {
      const body = req.body as { items?: number[] };
      const items: number[] = body?.items ?? [];

      // Step 1: Validate order
      span.addEvent('order-validation-start');
      await sleep(10);
      span.addEvent('order-validation-complete');

      // Step 2: Process payment
      const paymentSpan: Span = tracer.startSpan('process-payment');
      await sleep(40 + Math.random() * 60);
      paymentSpan.setAttribute('payment.provider', 'stripe-simulated');
      paymentSpan.addEvent('payment-processed', { amount: items.length * 29.99 });
      paymentSpan.end();

      // Step 3: Update inventory
      const inventorySpan: Span = tracer.startSpan('update-inventory');
      await sleep(20 + Math.random() * 30);
      inventorySpan.setAttribute('items_updated', items.length);
      inventorySpan.addEvent('inventory-updated');
      inventorySpan.end();

      // Step 4: Send notification
      const notificationSpan: Span = tracer.startSpan('send-notification');
      await sleep(15);
      notificationSpan.addEvent('notification-sent');
      notificationSpan.end();

      const order: Order = {
        orderId: `ORD-${Date.now()}`,
        items: items.length || 1,
        total: (items.length || 1) * 29.99,
        status: 'confirmed',
      };

      requestCounter.add(1, { endpoint: '/api/orders' });

      const response: OrderResponse = { order };
      res.status(201).json(response);
    });
  } finally {
    span.end();
  }
});

// GET /error — Simulate an error with exception recording
app.get('/error', async (req: Request, res: Response): Promise<void> => {
  const span: Span = tracer.startSpan('error-endpoint');
  try {
    throw new Error('Simulated error for demo purposes');
  } catch (err) {
    span.recordException(err as Error);
    span.setStatus({ code: 1, message: 'Error' });
    span.end();

    log('error', {
      level: 'error',
      msg: (err as Error).message,
      stack: (err as Error).stack,
      traceId: trace.getSpan(context.active())?.spanContext().traceId,
    });

    const response: ErrorResponse = { error: (err as Error).message };
    res.status(500).json(response);
  }
});

// GET /sleep/:ms — Simulate a slow operation
app.get('/sleep/:ms', async (req: Request, res: Response): Promise<void> => {
  const ms: number = Number(req.params.ms) || 100;
  const span: Span = tracer.startSpan('slow-operation');

  try {
    await sleep(ms);
    span.setAttribute('sleep.ms', ms);
    requestCounter.add(1, { endpoint: '/sleep' });

    const response: SleepResponse = { slept_ms: ms };
    res.json(response);
  } finally {
    span.end();
  }
});

// No-op: shutdown handled above via OTel SDK

// ── Start ──
app.listen(PORT, '0.0.0.0', () => {
  logSilent('info', `\n[App] Listening on http://0.0.0.0:${PORT}`);
  logSilent('info', `[App] OpenTelemetry traces → Tempo (OTLP)`);
  logSilent('info', `[App] OpenTelemetry metrics → Prometheus (OTLP)`);
  logSilent('info', `[App] Logs → Loki (OTLP via SDK LogRecordExporter)`);
  logSilent('info', `\n[App] Try: curl http://localhost:${PORT}/`);
  logSilent('info', `[App] Try: curl http://localhost:${PORT}/api/users`);
  logSilent('info', `[App] Try: curl -X POST http://localhost:${PORT}/api/orders`);
  logSilent('info', `[App] Try: curl http://localhost:${PORT}/error`);
  logSilent('info', `[App] Try: curl http://localhost:${PORT}/sleep/500`);
});
