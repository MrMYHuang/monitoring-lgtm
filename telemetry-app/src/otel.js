// ── OpenTelemetry Configuration ──
import otelApi from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION, ATTR_DEPLOYMENT_ENVIRONMENT_NAME } from '@opentelemetry/semantic-conventions';

const serviceName = process.env.OTEL_SERVICE_NAME || 'telemetry-demo';
const traceEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318';
const metricsEndpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || 'http://localhost:9090/api/v1/otlp/v1/metrics';
const logsEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT || 'http://localhost:3100/otlp';

export class OTelNodeInstrumentations {
  constructor() {
    const traceResource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: '1.0.0',
      [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: process.env.NODE_ENV || 'development',
    });

    this.sdk = new NodeSDK({
      resource: traceResource,
      traceExporter: new OTLPTraceExporter({
        url: `${traceEndpoint}/v1/traces`,
      }),
      metricReader: new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({
          url: metricsEndpoint,
        }),
        exportIntervalMillis: 10000,
      }),
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-http': {
            requestHook: (span, req) => {
              span.updateName(`HTTP ${req.method}`);
            },
          },
        }),
      ],
    });
  }

  // Emit a log record directly to Loki via OTLP HTTP
  async emitLog(severityText, body, attributes = {}) {
    const span = otelApi.trace.getActiveSpan();

    // OTLP timeUnixNano expects nanoseconds since Unix epoch.
    // Date.now() returns milliseconds, so multiply by 1_000_000.
    const now = Date.now();
    const timeUnixNano = BigInt(now) * 1_000_000n;

    // Guard against stale/zero timestamps (e.g., container startup edge cases)
    if (timeUnixNano < 946_684_800_000_000_000n) {
      // Pre-2000 timestamp — skip this log to avoid Loki rejection
      console.warn('[OTEL Log] Dropping log with stale timestamp (epoch issue)');
      return;
    }

    const payload = {
      resourceLogs: [{
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
            { key: 'service.version', value: { stringValue: '1.0.0' } },
            { key: 'deployment.environment', value: { stringValue: process.env.NODE_ENV || 'development' } },
            ...(span ? [
              { key: 'trace_id', value: { stringValue: span.spanContext().traceId } },
              { key: 'span_id', value: { stringValue: span.spanContext().spanId } },
            ] : []),
            ...Object.entries(attributes).map(([k, v]) => ({
              key: k,
              value: { stringValue: String(v) },
            })),
          ],
        },
        scopeLogs: [{
          scope: { name: 'telemetry-demo', version: '1.0.0' },
          logRecords: [{
            timeUnixNano: timeUnixNano.toString(),
            observedTimeUnixNano: timeUnixNano.toString(),
            severityText,
            body: { stringValue: typeof body === 'string' ? body : JSON.stringify(body) },
          }],
        }],
      }],
    };

    try {
      await fetch(`${logsEndpoint}/v1/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.error('[OTEL Log] Export failed:', err.message);
    }
  }

  async start() {
    await this.sdk.start();
    this._registerShutdown();
  }

  _registerShutdown() {
    const shutdown = async () => {
      await this.sdk.shutdown();
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }
}
