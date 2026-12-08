import { Body, Controller, HttpException, INestApplication, Logger, Module, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { HttpExceptionFilter, redactPath } from '../src/common/http-exception.filter';

@Controller('echo')
class EchoController {
  @Post()
  echo(@Body() body: Record<string, unknown>): Record<string, unknown> {
    return body;
  }
}

@Module({ controllers: [EchoController] })
class EchoModule {}

describe('HttpExceptionFilter with Express body-parser errors', () => {
  let app: INestApplication;
  let errorLog: jest.SpyInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [EchoModule] }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    // Mirrors the body parsing configured in main.ts.
    nest.setGlobalPrefix('api/v1');
    nest.use(express.json({ limit: '100kb', type: ['application/json', 'application/*+json'] }));
    nest.useGlobalFilters(new HttpExceptionFilter());
    await nest.init();
    app = nest;
  });

  beforeEach(() => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 413 PAYLOAD_TOO_LARGE (not a 500) for bodies over the limit', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/echo')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ blob: 'x'.repeat(200_000) }));

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body is too large',
    });
    expect(typeof res.body.requestId).toBe('string');
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('returns 415 UNSUPPORTED_MEDIA_TYPE for an unsupported charset', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/echo')
      .set('content-type', 'application/json; charset=bogus')
      .send('{}');

    expect(res.status).toBe(415);
    expect(res.body).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('maps Prisma P2023 (malformed id) to 400 instead of 500', () => {
    const filter = new HttpExceptionFilter();
    const json = jest.fn();
    const response = { headersSent: false, setHeader: jest.fn(), status: jest.fn(() => ({ json })) };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({ headers: {}, method: 'GET', path: '/visitor-passes/abc' }),
      }),
    };
    const malformed = new Prisma.PrismaClientKnownRequestError('Inconsistent column data: invalid uuid', {
      code: 'P2023',
      clientVersion: Prisma.prismaVersion.client,
    });

    filter.catch(malformed, host as never);

    expect(response.status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('still masks genuine server errors as INTERNAL_ERROR', async () => {
    const filter = new HttpExceptionFilter();
    const json = jest.fn();
    const response = { headersSent: false, setHeader: jest.fn(), status: jest.fn(() => ({ json })) };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({ headers: {}, method: 'GET', path: '/x' }),
      }),
    };
    // An error that carries a status but is not marked safe to expose.
    const internal = Object.assign(new Error('db password=secret'), { status: 400 });

    filter.catch(internal, host as never);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' }),
    );
  });
});

describe('HttpExceptionFilter server-error logging', () => {
  function run(exception: unknown, path = '/api/v1/x') {
    const filter = new HttpExceptionFilter();
    const json = jest.fn();
    const response = { headersSent: false, setHeader: jest.fn(), status: jest.fn(() => ({ json })) };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({ headers: { 'x-request-id': 'req-12345678' }, method: 'POST', path }),
      }),
    };
    filter.catch(exception, host as never);
    return { response, json };
  }

  let errorLog: jest.SpyInstance;
  beforeEach(() => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorLog.mockRestore());

  it('logs an unexpected error with request id and stack, secrets redacted, and hides it from the client', () => {
    const boom = new Error('connect failed postgresql://societyos:hunter2@db:5432/app password=hunter2');
    const { response, json } = run(boom);

    expect(response.status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred', requestId: 'req-12345678' }),
    );
    expect(errorLog).toHaveBeenCalledTimes(1);
    const [line, stack] = errorLog.mock.calls[0] as [string, string];
    expect(line).toContain('req-12345678');
    expect(line).toContain('500');
    expect(stack).toContain('connect failed');
    expect(stack).toContain('at ');
    expect(`${line}${stack}`).not.toContain('hunter2');
  });

  it('logs and masks a 5xx HttpException, dropping its message and details from the response', () => {
    const { response, json } = run(
      new HttpException({ code: 'UPSTREAM', message: 'sms key sk_live_abc failed', details: { key: 'sk_live_abc' } }, 503),
    );

    expect(response.status).toHaveBeenCalledWith(503);
    const body = json.mock.calls[0][0] as Record<string, unknown>;
    expect(body).toMatchObject({ code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' });
    expect(body).not.toHaveProperty('details');
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it('redacts device push tokens in the logged path and does not log 4xx as errors', () => {
    run(new Error('x'), '/api/v1/device-api/push/sos_dev_secret/hikvision');
    expect(errorLog.mock.calls[0][0]).not.toContain('sos_dev_secret');

    errorLog.mockClear();
    run(new HttpException('nope', 403));
    expect(errorLog).not.toHaveBeenCalled();
  });
});

describe('redactPath', () => {
  it('strips the device push token from logged paths', () => {
    expect(redactPath('/api/v1/device-api/push/sos_dev_abc123/hikvision')).toBe('/api/v1/device-api/push/[REDACTED]/hikvision');
    expect(redactPath('/api/v1/visitor-passes/abc')).toBe('/api/v1/visitor-passes/abc');
    expect(redactPath('/api/v1/Device-API/PUSH/sos_dev_abc123/dahua')).toBe('/api/v1/device-api/push/[REDACTED]/dahua');
  });
});
