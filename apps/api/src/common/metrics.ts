import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { createServer } from 'node:http';

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });

export const httpRequests = new Counter({
  name: 'societyos_http_requests_total',
  help: 'HTTP requests by method, registered route and status',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [metricsRegistry],
});
export const httpDuration = new Histogram({
  name: 'societyos_http_request_duration_seconds',
  help: 'Wall-clock time spent serving an HTTP request',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 2, 5, 10],
  registers: [metricsRegistry],
});
export const accessDecisions = new Counter({
  name: 'societyos_access_decisions_total',
  help: 'Access verification results and recorded vendor biometric decisions',
  labelNames: ['decision', 'source'] as const,
  registers: [metricsRegistry],
});
export const gateCommandOutcomes = new Counter({
  name: 'societyos_gate_command_outcomes_total',
  help: 'Terminal gate command transitions observed by the API',
  labelNames: ['outcome'] as const,
  registers: [metricsRegistry],
});
for (const outcome of ['executed', 'failed', 'expired']) {
  gateCommandOutcomes.labels(outcome).inc(0);
}
export const redisFallbacks = new Counter({
  name: 'societyos_rate_limit_redis_fallbacks_total',
  help: 'Rate limit checks performed in memory or denied when Redis was unavailable',
  labelNames: ['mode'] as const,
  registers: [metricsRegistry],
});
for (const mode of ['memory', 'fail_closed']) redisFallbacks.labels(mode).inc(0);

interface MetricsSources {
  checkPostgres: () => Promise<boolean>;
  outboxDepth: () => Promise<{ pending: number; failed: number }>;
  mqttConnected: () => boolean;
  redisReady: () => boolean;
}

export const METRICS_PORT = 9464;

export function createMetricsServer(sources: MetricsSources) {
  const registry = new Registry();
  const mqtt = new Gauge({ name: 'societyos_mqtt_connected', help: 'MQTT connection state', registers: [registry] });
  const redis = new Gauge({ name: 'societyos_redis_ready', help: 'Redis client readiness', registers: [registry] });
  const postgres = new Gauge({ name: 'societyos_postgres_up', help: 'PostgreSQL probe succeeded', registers: [registry] });
  const outbox = new Gauge({
    name: 'societyos_notification_outbox_depth',
    help: 'Number of notifications per outbox status',
    labelNames: ['status'] as const,
    registers: [registry],
  });
  const outboxUp = new Gauge({
    name: 'societyos_notification_outbox_up',
    help: 'The notification outbox count succeeded',
    registers: [registry],
  });

  const refresh = async () => {
    mqtt.set(Number(sources.mqttConnected()));
    redis.set(Number(sources.redisReady()));
    const up = await sources.checkPostgres().catch(() => false);
    postgres.set(Number(up));
    const depth = up ? await sources.outboxDepth().catch(() => undefined) : undefined;
    outbox.reset();
    outboxUp.set(Number(depth !== undefined));
    if (depth) {
      outbox.set({ status: 'pending' }, depth.pending);
      outbox.set({ status: 'failed' }, depth.failed);
    }
  };

  let inFlight: Promise<string> | undefined;
  return createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    inFlight ??= refresh()
      .then(async () => (await metricsRegistry.metrics()) + (await registry.metrics()))
      .finally(() => { inFlight = undefined; });
    void inFlight.then(
      (metrics) => res.writeHead(200, { 'Content-Type': registry.contentType }).end(metrics),
      () => res.writeHead(503).end(),
    );
  });
}
