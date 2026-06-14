// ── OpenTelemetry Configuration ──
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
} from '@opentelemetry/semantic-conventions';

const serviceName: string = process.env.OTEL_SERVICE_NAME || 'telemetry-demo';
const traceEndpoint: string = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318';
const metricsEndpoint: string = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || 'http://localhost:9090/api/v1/otlp/v1/metrics';
const logsEndpoint: string = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT || 'http://localhost:3100/otlp';

export class OTelNodeInstrumentations {
  private sdk: NodeSDK;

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
        exportIntervalMillis: 10_000,
      }),
      logRecordProcessors: [
        new BatchLogRecordProcessor(
          new OTLPLogExporter({
            url: `${logsEndpoint}/v1/logs`,
          })
        ),
      ],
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

  async start(): Promise<void> {
    this.sdk.start();
  }

  shutdown(): void {
    this.sdk.shutdown();
  }
}
