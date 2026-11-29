import express from 'express';
import request from 'supertest';
import { createMetricsServer, metricsRegistry } from '../src/common/metrics';
import { requestTelemetry } from '../src/common/request-telemetry';

describe('HTTP observability', () => {
  it('correlates responses and emits only allowlisted fields with bounded route labels', async () => {
    const logs: string[] = [];
    const app = express();
    app.use(requestTelemetry((line) => logs.push(line)));
    app.use(express.json());
    app.post('/passes/:passId', (_req, res) => {
      res.setHeader('Set-Cookie', 'session=outgoing-secret');
      res.status(201).json({ token: 'response-token' });
    });

    const traced = await request(app)
      .post('/passes/private-pass-id?code=query-code')
      .set('Authorization', 'Bearer auth-secret')
      .set('Cookie', 'session=incoming-secret')
      .set('X-Request-Id', 'trace-12345')
      .send({ password: 'body-password', token: 'body-token', code: 'body-code', pin: 'body-pin' })
      .expect(201);
    const unmatched = await request(app)
      .get('/unmatched/private-resource')
      .set('X-Request-Id', 'invalid request id')
      .expect(404);

    expect(traced.headers['x-request-id']).toBe('trace-12345');
    expect(unmatched.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(logs.map((line) => JSON.parse(line))).toEqual([
      {
        timestamp: expect.any(String), event: 'http_request', requestId: 'trace-12345', method: 'POST',
        route: '/passes/:passId', status: 201, durationMs: expect.any(Number),
      },
      {
        timestamp: expect.any(String), event: 'http_request', requestId: unmatched.headers['x-request-id'], method: 'GET',
        route: 'unmatched', status: 404, durationMs: expect.any(Number),
      },
    ]);
    const metrics = await metricsRegistry.metrics();
    expect(metrics).toContain('societyos_http_requests_total{method="POST",route="/passes/:passId",status="201"} 1');
    expect(metrics).toContain('societyos_http_request_duration_seconds_count{method="POST",route="/passes/:passId",status="201"} 1');
    expect(metrics).toContain('societyos_http_requests_total{method="GET",route="unmatched",status="404"} 1');
    expect(metrics).not.toMatch(/private-pass-id|private-resource|query-code|trace-12345/);
  });

  it('exposes process and dependency metrics through the dedicated listener', async () => {
    let postgresUp = true;
    const server = createMetricsServer({
      checkPostgres: async () => postgresUp,
      outboxDepth: async () => ({ pending: 12, failed: 3 }),
      mqttConnected: () => true,
      redisReady: () => false,
    });

    await request(server).get('/api/v1/metrics').expect(404);
    const healthy = await request(server).get('/metrics').expect(200);
    expect(healthy.text).toContain('process_cpu_seconds_total');
    expect(healthy.text).toContain('societyos_postgres_up 1');
    expect(healthy.text).toContain('societyos_mqtt_connected 1');
    expect(healthy.text).toContain('societyos_redis_ready 0');
    expect(healthy.text).toContain('societyos_notification_outbox_depth{status="pending"} 12');
    expect(healthy.text).toContain('societyos_notification_outbox_depth{status="failed"} 3');

    postgresUp = false;
    const degraded = await request(server).get('/metrics').expect(200);
    expect(degraded.text).toContain('societyos_postgres_up 0');
    expect(degraded.text).not.toContain('societyos_notification_outbox_depth{');
  });
});
