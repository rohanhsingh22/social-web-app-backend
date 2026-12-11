import { Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { RequestLoggingMiddleware } from './request-logging.middleware';

describe('RequestLoggingMiddleware', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([200, 400, 500])(
    'redacts tokens in completed requests with status %s',
    (statusCode) => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      let finish = () => {};
      const response = {
        statusCode,
        on: jest.fn((_event: string, callback: () => void) => {
          finish = callback;
        }),
      } as unknown as Response;
      const next = jest.fn();
      new RequestLoggingMiddleware().use(
        {
          method: 'POST',
          path: '/admin/staff/invitations/secret-token/accept/',
        } as Request,
        response,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
      finish();
      const calls = [
        ...log.mock.calls,
        ...warn.mock.calls,
        ...error.mock.calls,
      ];
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toContain(
        '/admin/staff/invitations/[redacted]/accept/',
      );
      expect(calls[0][0]).not.toContain('secret-token');
    },
  );
});
