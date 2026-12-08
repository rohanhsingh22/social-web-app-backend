import { validateVoiceMessage } from './voice-message';

function voiceClip(samples: number, declaredSamples = samples) {
  const bytes = Buffer.alloc(44 + samples);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8_000, 24);
  bytes.writeUInt32LE(8_000, 28);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(declaredSamples, 40);
  return bytes.toString('base64');
}

describe('voice messages', () => {
  it('rejects clips shorter than one second', () => {
    for (const samples of [2, 4_000, 7_998]) {
      expect(() => validateVoiceMessage(undefined, voiceClip(samples))).toThrow('INVALID_VOICE_MESSAGE');
    }
  });

  it('accepts a one-second clip', () => {
    const clip = voiceClip(8_000);
    expect(validateVoiceMessage(undefined, clip)).toBe(clip);
  });

  it('accepts a ten-second clip', () => {
    const clip = voiceClip(80_000);
    expect(validateVoiceMessage(undefined, clip)).toBe(clip);
  });

  it('rejects oversized, empty or malformed clips', () => {
    for (const clip of [voiceClip(80_002, 8_000), voiceClip(0), voiceClip(8_000, 6_000), 'AAAA']) {
      expect(() => validateVoiceMessage(undefined, clip)).toThrow('INVALID_VOICE_MESSAGE');
    }
  });

  it('rejects a clip combined with a text message', () => {
    expect(() => validateVoiceMessage('hello', voiceClip(8_000))).toThrow('VOICE_MESSAGE_WITH_TEXT');
  });
});
