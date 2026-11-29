import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger, RequestMethod, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import express from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { getEnv } from './config';
import { ACCESS_COOKIE } from './auth/auth.constants';
import { createMetricsServer, METRICS_PORT } from './common/metrics';
import { requestTelemetry } from './common/request-telemetry';
import { PrismaService } from './common/prisma.service';
import { RateLimitService } from './common/rate-limit.service';
import { runWithRlsBypass } from './common/rls-context';
import { MqttService } from './devices/mqtt.service';

async function bootstrap(): Promise<void> {
  const env = getEnv();
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    logger: env.isProduction
      ? ['error', 'warn', 'log']
      : ['error', 'warn', 'log', 'debug', 'verbose'],
  });

  // ZKTeco terminals hardcode /iclock/* paths, so these routes live outside the API prefix.
  app.setGlobalPrefix('api/v1', {
    exclude: ['cdata', 'getrequest', 'devicecmd'].map((path) => ({
      path: `iclock/${path}`,
      method: RequestMethod.ALL,
    })),
  });
  app.disable('x-powered-by');
  if (env.isProduction) app.set('trust proxy', 1);

  app.use(requestTelemetry(env.isProduction ? (line) => process.stdout.write(line + '\n') : undefined));

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-site' },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  // ADMS bodies are tab-separated text and firmwares send inconsistent Content-Types, so accept
  // any type here. Registered before the JSON parser; body-parser skips already-parsed bodies.
  app.use('/iclock', express.text({ type: () => true, limit: '1mb' }));
  app.use(
    express.json({
      limit: '100kb',
      type: ['application/json', 'application/*+json'],
      verify: (req: express.Request & { rawBody?: Buffer }, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: false, limit: '50kb' }));
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/$/, '');
      return callback(null, env.corsOrigins.includes(normalized));
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Request-Id',
      'X-Requested-With',
      'X-Client-Type',
      'X-Auth-Mode',
    ],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      forbidUnknownValues: true,
      stopAtFirstError: true,
      validationError: { target: false, value: false },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter(env.isProduction));
  app.enableShutdownHooks();

  if (env.swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('SocietyOS API')
      .setDescription('Residential society management and intelligent gate access control')
      .setVersion('1.0.0')
      .addBearerAuth()
      .addCookieAuth(ACCESS_COOKIE, { type: 'apiKey', in: 'cookie' }, 'cookie')
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: { persistAuthorization: true, withCredentials: true },
    });
  }

  await app.listen(env.port);
  if (process.env.OBSERVABILITY_ENABLED === 'true') {
    const prisma = app.get(PrismaService);
    const mqtt = app.get(MqttService);
    const rateLimit = app.get(RateLimitService);
    // Bound database work so dependency failure does not also hide the API process metrics.
    const probeOptions = { maxWait: 1_000, timeout: 2_000 };
    const metrics = createMetricsServer({
      checkPostgres: () => prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        return true;
      }, probeOptions),
      outboxDepth: () =>
        runWithRlsBypass('METRICS_OUTBOX_DEPTH', () =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL statement_timeout = '1500ms'`;
            const rows = await tx.notification.groupBy({
              by: ['status'],
              where: { status: { in: ['PENDING', 'FAILED'] } },
              _count: { _all: true },
            });
            return {
              pending: rows.find((row) => row.status === 'PENDING')?._count._all ?? 0,
              failed: rows.find((row) => row.status === 'FAILED')?._count._all ?? 0,
            };
          }, probeOptions),
        ),
      mqttConnected: () => mqtt.connected,
      redisReady: () => rateLimit.redisReady,
    });
    app.getHttpServer().once('close', () => metrics.close());
    try {
      await new Promise<void>((resolve, reject) => {
        metrics.once('error', reject);
        metrics.listen(METRICS_PORT, '0.0.0.0', () => {
          metrics.removeListener('error', reject);
          resolve();
        });
      });
    } catch (error) {
      await app.close();
      throw error;
    }
  }
  logger.log(`SocietyOS API listening on port ${env.port}`);
  if (env.swaggerEnabled) logger.log(`API documentation: http://localhost:${env.port}/api/docs`);
}

void bootstrap().catch((error) => {
  const logger = new Logger('Bootstrap');
  logger.error('Fatal startup error', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
