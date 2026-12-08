import { BadRequestException } from '@nestjs/common';
import { ChannelReactionEmoji } from '@prisma/client';

export const CHAT_MESSAGE_MAX_LENGTH = 150;
export const CHAT_MESSAGE_MAX_RAW_LENGTH = CHAT_MESSAGE_MAX_LENGTH * 27;
const chatEmotePattern = /:(blob_[a-z_]{1,20}):/g;

export function validateChatMessageBody(body: unknown): string {
  const text = typeof body === 'string' ? body : '';
  const trimmed = text.trim();
  if (!trimmed) {
    throw new BadRequestException('MESSAGE_REQUIRED');
  }
  if (text.length > CHAT_MESSAGE_MAX_RAW_LENGTH || text.replace(
    chatEmotePattern,
    (token, id: string) => Object.hasOwn(ChannelReactionEmoji, id) ? ' ' : token,
  ).length > CHAT_MESSAGE_MAX_LENGTH) {
    throw new BadRequestException('MESSAGE_TOO_LONG');
  }
  return trimmed;
}
