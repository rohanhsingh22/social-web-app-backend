import { BadRequestException } from '@nestjs/common';

export const CHAT_MESSAGE_MAX_LENGTH = 150;

export function validateChatMessageBody(body: unknown): string {
  const text = typeof body === 'string' ? body : '';
  const trimmed = text.trim();
  if (!trimmed) {
    throw new BadRequestException('MESSAGE_REQUIRED');
  }
  if (text.length > CHAT_MESSAGE_MAX_LENGTH) {
    throw new BadRequestException('MESSAGE_TOO_LONG');
  }
  return trimmed;
}
