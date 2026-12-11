import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { safeRequestPath } from './request-path';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const context = host.switchToHttp();
    const request = context.getRequest<Request>();
    const response = context.getResponse<Response>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const message = this.resolveMessage(exception);
    const path = safeRequestPath(request.path);
    const detail = `${request.method} ${path}`;

    if (status >= 500) {
      this.logger.error(
        `${detail} ${status} ${message}`,
        exception instanceof Error ? exception.stack : undefined,
      );
    } else {
      this.logger.warn(`${detail} ${status} ${message}`);
    }

    if (response.headersSent) {
      return;
    }

    const body =
      exception instanceof HttpException ? exception.getResponse() : null;
    const retry =
      body && typeof body === 'object'
        ? (body as { retryAfterMs?: unknown; retryAt?: unknown })
        : null;
    if (typeof retry?.retryAfterMs === 'number' && retry.retryAfterMs > 0) {
      response.setHeader('Retry-After', Math.ceil(retry.retryAfterMs / 1000));
    }
    response.status(status).json({
      statusCode: status,
      code: this.resolveCode(exception),
      message,
      timestamp: new Date().toISOString(),
      path,
      ...(typeof retry?.retryAfterMs === 'number' && {
        retryAfterMs: retry.retryAfterMs,
      }),
      ...(typeof retry?.retryAt === 'string' && { retryAt: retry.retryAt }),
    });
  }

  private resolveMessage(exception: unknown): string {
    if (exception instanceof HttpException) {
      const body = exception.getResponse();

      if (typeof body === 'string') {
        return body;
      }

      if (body && typeof body === 'object') {
        const message = (body as { message?: unknown }).message;

        if (Array.isArray(message)) {
          return message.join(', ');
        }

        if (typeof message === 'string') {
          return message;
        }
      }
    }

    return 'Internal server error';
  }

  private resolveCode(exception: unknown): string | undefined {
    if (!(exception instanceof HttpException)) {
      return undefined;
    }

    const body = exception.getResponse();

    if (typeof body === 'string') {
      return body;
    }

    if (body && typeof body === 'object') {
      const message = (body as { message?: unknown }).message;

      if (typeof message === 'string') {
        return message;
      }
    }

    return undefined;
  }
}
