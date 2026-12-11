import { ArgumentsHost, HttpException, Logger } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';

describe('AllExceptionsFilter', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  function respond(error: unknown, path = '/profiles/me', headersSent = false) {
    const response = {
      headersSent,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      setHeader: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST', path }),
        getResponse: () => response,
      }),
    } as unknown as ArgumentsHost;
    new AllExceptionsFilter().catch(error, host);
    return response;
  }

  it('keeps unexpected error details out of client responses', () => {
    const error = new Error('database credentials and SQL details');
    const response = respond(error);
    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Internal server error',
      }),
    );
    expect(JSON.stringify(response.json.mock.calls)).not.toContain(
      error.message,
    );
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      expect.any(String),
      error.stack,
    );
  });

  it('preserves public error codes and retry metadata', () => {
    const response = respond(
      new HttpException(
        {
          message: 'RATE_LIMITED',
          retryAfterMs: 1500,
          retryAt: '2026-12-11T10:00:00Z',
        },
        429,
      ),
    );
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', 2);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'RATE_LIMITED',
        retryAfterMs: 1500,
        retryAt: '2026-12-11T10:00:00Z',
      }),
    );
  });

  it('redacts invitation credentials in error logs and response paths', () => {
    const response = respond(
      new HttpException('INVALID_INVITATION', 400),
      '/admin/staff/invitations/secret-token/accept',
    );
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/admin/staff/invitations/[redacted]/accept',
      }),
    );
    expect(
      JSON.stringify((Logger.prototype.warn as jest.Mock).mock.calls),
    ).not.toContain('secret-token');
  });

  it('does not write a second response after headers are sent', () => {
    const response = respond(new Error('failure'), '/profiles/me', true);
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });
});
