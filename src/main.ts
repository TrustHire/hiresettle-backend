import './tracing';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger, RequestMethod } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import * as Sentry from '@sentry/node';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { LocaleMiddleware } from './common/middleware/locale.middleware';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { TooManyRequestsHeadersFilter } from './common/filters/too-many-requests-headers.filter';
import { TracingInterceptor } from './common/interceptors/tracing.interceptor';
import { assertSecureJwtSecret } from './common/utils/jwt-secret.util';
import { JwtService } from '@nestjs/jwt';
import { HttpMetricsInterceptor } from './metrics/http-metrics.interceptor';
import { MetricsService } from './metrics/metrics.service';

async function bootstrap() {
  // rawBody: needed to verify HMAC signatures on inbound ATS webhooks.
  const app = await NestFactory.create(AppModule, { bufferLogs: true, rawBody: true });
  const logger = app.get(WINSTON_MODULE_NEST_PROVIDER);
  app.useLogger(logger);

  const config = app.get(ConfigService);
  const nodeEnv = config.get<string>('NODE_ENV');

  if (!['test', 'ci'].includes(nodeEnv ?? '')) {
    assertSecureJwtSecret(config.get<string>('JWT_SECRET') ?? '');
  }

  const port = config.get<number>('PORT', 3000);
  const apiPrefix = config.get<string>('API_PREFIX', 'api/v1');
  const allowedOriginsStr = config.get<string>(
    'ALLOWED_ORIGINS',
    'http://localhost:3001',
  );
  const allowedOrigins = allowedOriginsStr
    .split(',')
    .map((origin) => origin.trim());
  const sentryDsn = config.get<string>('SENTRY_DSN');

  if (sentryDsn && !['test', 'ci'].includes(nodeEnv ?? '')) {
    Sentry.init({
      dsn: sentryDsn,
      tracesSampleRate: 1.0,
    });
    app.use(Sentry.Handlers.requestHandler());
    app.use(Sentry.Handlers.errorHandler());
  }

  // Configure Helmet security headers
  app.use(
    helmet({
      contentSecurityPolicy: false, // Disable CSP for API context
      hsts: {
        maxAge: 31536000, // 1 year in seconds
        includeSubDomains: true,
        preload: true,
      },
      frameguard: {
        action: 'deny', // X-Frame-Options: DENY
      },
    }),
  );

  // Configure CORS
  const corsOriginValidator = (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ) => {
    // Allow requests with no origin (like curl, Postman, etc.)
    if (!origin) {
      return callback(null, true);
    }
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    const msg =
      'The CORS policy for this site does not allow access from the specified origin.';
    return callback(new Error(msg), false);
  };

  app.enableCors({
    origin: corsOriginValidator,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept-Language'],
    credentials: true,
  });

  // Resolve the request locale (Accept-Language, then the user's saved locale,
  // then English) so the global exception filter can localize error messages.
  app.use(new LocaleMiddleware().use.bind(new LocaleMiddleware()));

  app.setGlobalPrefix(apiPrefix, {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'docs', method: RequestMethod.GET },
      { path: 'docs-json', method: RequestMethod.GET },
      { path: 'metrics', method: RequestMethod.GET },
    ],
  });

  // Enable graceful shutdown hooks
  app.enableShutdownHooks();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const metricsService = app.get(MetricsService);
  app.useGlobalInterceptors(
    new HttpMetricsInterceptor(metricsService),
    new TracingInterceptor(),
    new TransformInterceptor(),
  );

  // Ensure TooManyRequests always has required headers.
  // Keep HttpExceptionFilter as the primary formatter.
  app.useGlobalFilters(new TooManyRequestsHeadersFilter());
  app.useGlobalFilters(app.get(HttpExceptionFilter));

  if (nodeEnv !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('HireSettle API')
      .setDescription(
        'Backend API for HireSettle — milestone-based recruiter fee escrow on Stellar Soroban',
      )
      .setVersion('1.0')
      .addBearerAuth()
      .addApiKey(
        { type: 'apiKey', name: 'X-Api-Key', in: 'header', description: 'Server-to-server API key' },
        'api-key',
      )
      .addTag('engagements', 'Recruitment engagement lifecycle')
      .addTag('milestones', 'Milestone proof, unlock, and confirmation')
      .addTag('events', 'On-chain Stellar event feed')
      .addTag('notifications', 'User notifications')
      .addTag('auth', 'Email/password, Google OAuth, and session management')
      .addTag('health', 'Health check endpoints')
      .setBasePath(apiPrefix)
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document, {
      swaggerOptions: { persistAuthorization: true },
    });

    // Add docs-json endpoint for Postman import
    const httpAdapter = app.getHttpAdapter();
    httpAdapter.get('/docs-json', (req: any, res: any) => {
      res.json(document);
    });

    logger.log(`Swagger docs available at http://localhost:${port}/docs`);
    logger.log(`OpenAPI JSON available at http://localhost:${port}/docs-json`);
  }

  if (nodeEnv !== 'production') {
    const { createBullBoard } = await import('@bull-board/api');
    const { BullMQAdapter } = await import('@bull-board/api/bullMQAdapter');
    const { ExpressAdapter } = await import('@bull-board/express');
    const { Queue } = await import('bullmq');

    const redisUrl = config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = { url: redisUrl };

    const serverAdapter = new ExpressAdapter();
    serverAdapter.setBasePath('/admin/queues');

    createBullBoard({
      queues: [
        new BullMQAdapter(new Queue('email', { connection })),
        new BullMQAdapter(new Queue('stellar-tx', { connection })),
        new BullMQAdapter(new Queue('webhook', { connection })),
      ],
      serverAdapter,
    });

    const jwtService = app.get(JwtService);
    const httpAdapter = app.getHttpAdapter();
    const instance: any = httpAdapter.getInstance();

    instance.use('/admin/queues', (req: any, res: any, next: any) => {
      const token = req.headers.authorization?.split(' ')[1];
      if (!token) return res.status(401).json({ message: 'Unauthorized' });
      try {
        const payload: any = jwtService.verify(token);
        if (payload.role !== 'ADMIN') return res.status(403).json({ message: 'Forbidden' });
        next();
      } catch {
        res.status(401).json({ message: 'Invalid token' });
      }
    });

    instance.use('/admin/queues', serverAdapter.getRouter());
    logger.log('Bull Board available at http://localhost:' + port + '/admin/queues');
  }

  await app.listen(port);
  logger.log(`HireSettle API running on http://localhost:${port}/${apiPrefix}`);
}

bootstrap();
