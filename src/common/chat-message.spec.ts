import { ChannelReactionEmoji } from '@prisma/client';
import { validateChatMessageBody } from './chat-message';

describe('chat emote message validation', () => {
  it('counts every registered emote as one character and keeps the original message', () => {
    const ids = Object.keys(ChannelReactionEmoji).filter((id) => id.startsWith('blob_'));
    expect(ids).toContain('blob_thumbs_up');
    for (const id of ids) {
      const body = 'x'.repeat(149) + `:${id}:`;
      expect(validateChatMessageBody(body)).toBe(body);
      expect(() => validateChatMessageBody(body + '!')).toThrow('MESSAGE_TOO_LONG');
    }
  });

  it('counts unknown shortcodes as ordinary text', () => {
    expect(() => validateChatMessageBody('x'.repeat(149) + ':blob_unknown:')).toThrow('MESSAGE_TOO_LONG');
  });
});
