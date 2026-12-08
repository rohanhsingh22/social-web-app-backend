import { BadRequestException } from '@nestjs/common';

const HEADER_SIZE = 44;
const SAMPLE_RATE = 8_000;
const MAX_SAMPLES = SAMPLE_RATE * 10;
export const VOICE_BASE64_MAX_LENGTH = Math.ceil((HEADER_SIZE + MAX_SAMPLES) / 3) * 4;
export const VOICE_MESSAGE_BODY = 'Voice message';

export function validateVoiceMessage(body: unknown, voiceAudio: unknown) {
  if (body !== undefined && body !== '') {
    throw new BadRequestException('VOICE_MESSAGE_WITH_TEXT');
  }

  if (typeof voiceAudio !== 'string' || voiceAudio.length > VOICE_BASE64_MAX_LENGTH) {
    throw new BadRequestException('INVALID_VOICE_MESSAGE');
  }

  const wav = Buffer.from(voiceAudio, 'base64');
  if (
    wav.length < HEADER_SIZE + SAMPLE_RATE ||
    wav.length > HEADER_SIZE + MAX_SAMPLES ||
    wav.toString('base64') !== voiceAudio ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== SAMPLE_RATE ||
    wav.readUInt32LE(28) !== SAMPLE_RATE ||
    wav.readUInt16LE(32) !== 1 ||
    wav.readUInt16LE(34) !== 8 ||
    wav.toString('ascii', 36, 40) !== 'data' ||
    wav.readUInt32LE(40) !== wav.length - HEADER_SIZE ||
    wav.length % 2 !== 0
  ) {
    throw new BadRequestException('INVALID_VOICE_MESSAGE');
  }

  return voiceAudio;
}
