import { Request, RequestHandler } from 'express';
import { resolveRequestId } from './http-exception.filter';
import { httpDuration, httpRequests } from './metrics';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function requestRoute(req: Request): string {
  const path: unknown = req.route?.path;
  return typeof path === 'string' ? path : 'unmatched';
}

export function requestTelemetry(writeLog?: (line: string) => void): RequestHandler {
  return (req, res, next) => {
    const requestId = resolveRequestId(req, res);
    req.headers['x-request-id'] = requestId;
    const start = process.hrtime.bigint();

    res.once('close', () => {
      const method = METHODS.has(req.method) ? req.method : 'OTHER';
      const route = requestRoute(req);
      const status = res.writableFinished ? res.statusCode : 499;
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const labels = { method, route, status: String(status) };
      httpRequests.inc(labels);
      httpDuration.observe(labels, seconds);

      // Allowlist only. Headers, bodies, errors and raw URLs can all carry credentials.
      writeLog?.(JSON.stringify({
        timestamp: new Date().toISOString(),
        event: 'http_request',
        requestId,
        method,
        route,
        status,
        durationMs: seconds * 1000,
      }));
    });
    next();
  };
}
