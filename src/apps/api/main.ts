import * as cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { NestExpressApplication } from '@nestjs/platform-express';
import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setupExpressErrorHandler } from '@sentry/nestjs';
import { AllExceptionsFilter } from '@app/common/all-exceptions.filter';
import { initSentry } from '@app/common/sentry';
import { ChannelsService } from '@app/modules/channels/channels.service';
import { ApiAppModule } from './api-app.module';
import type { Request, Response, NextFunction } from 'express';

async function bootstrap() {
  initSentry('api');
  const logger = new Logger('ApiBootstrap');
  const app = await NestFactory.create<NestExpressApplication>(ApiAppModule);
  const config = app.get(ConfigService);
  const corsOrigins = config.getOrThrow<string[]>('app.corsOrigins');

  app.use(helmet());
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '128kb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    const adminRequest = req.path === '/admin' || req.path.startsWith('/admin/');
    if (adminRequest) {
      res.setHeader('Cache-Control', 'no-store');
    }
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const path = req.path.replace(
        /^(\/admin\/staff\/invitations\/)[^/]+(\/accept)$/,
        '$1[redacted]$2',
      );
      logger.log(`${req.method} ${path} - ${ms.toFixed(2)}ms`);
    });
    next();
  });
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  setupExpressErrorHandler(app);

  app.enableShutdownHooks();
  await app.init();

  try {
    await app.get(ChannelsService).warmDefaultMessageCache();
    logger.log('Default channel message cache warmed');
  } catch (error) {
    logger.warn(
      `Default channel cache warmup skipped: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
  }

  const port = config.getOrThrow<number>('app.port');
  await app.listen(port);
  logger.log(`API app listening on port ${port}`);
}

void bootstrap();
