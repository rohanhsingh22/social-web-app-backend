import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';

export type BrowserSlot = 'primary' | 'secondary';

export function browserSlot(value?: string): BrowserSlot {
  if (value === undefined || value === 'primary') return 'primary';
  if (value === 'secondary') return value;
  throw new BadRequestException('INVALID_ACCOUNT_SLOT');
}

export function requestSlot(request: Request): BrowserSlot {
  return browserSlot(request.header('x-hirotoli-account-slot'));
}

export function requireTrustedBrowserOrigin(
  request: Request,
  config: ConfigService,
) {
  const origin = request.header('origin');
  const allowed = config.get<string[]>('app.corsOrigins') ?? [];
  if (
    (origin && !allowed.includes(origin)) ||
    (!origin && request.header('sec-fetch-site') === 'cross-site')
  ) {
    throw new ForbiddenException('UNTRUSTED_BROWSER_ORIGIN');
  }
}

export function otherSlot(slot: BrowserSlot): BrowserSlot {
  return slot === 'primary' ? 'secondary' : 'primary';
}

function cookieName(slot: BrowserSlot) {
  return slot === 'primary' ? 'refresh_token' : 'refresh_token_secondary';
}

export function refreshCookie(
  request: Request,
  slot = requestSlot(request),
): string | undefined {
  return request.cookies?.[cookieName(slot)];
}

export function sessionCookieOptions(config: ConfigService) {
  const secure = config.get<string>('app.nodeEnv') === 'production';
  return {
    httpOnly: true,
    sameSite: secure ? ('none' as const) : ('lax' as const),
    secure,
    path: '/',
  };
}

export function setRefreshCookie(
  response: Response,
  config: ConfigService,
  slot: BrowserSlot,
  token: string,
  expires: Date,
) {
  response.cookie(cookieName(slot), token, {
    ...sessionCookieOptions(config),
    expires,
  });
}

export function clearRefreshCookie(response: Response, slot: BrowserSlot) {
  response.clearCookie(cookieName(slot), { path: '/' });
}
