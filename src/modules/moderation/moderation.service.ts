import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { maskBannedWords } from './banned-word-masking';

const REPEATED_CHARACTER_PATTERN = /(.)\1{14,}/;
const URL_PATTERN = /https?:\/\/|www\./i;

@Injectable()
export class ModerationService {
  constructor(private readonly prisma: PrismaService) {}

  async assertMessageAllowed(body: string): Promise<void> {
    this.assertNotSpam(body);
    const { matches } = maskBannedWords(body, await this.activeRules());
    if (matches.length > 0) throw new BadRequestException('BANNED_WORD');
  }

  async moderateChatText(body: string): Promise<string> {
    this.assertNotSpam(body);
    return maskBannedWords(body, await this.activeRules()).maskedText;
  }

  private activeRules() {
    return this.prisma.bannedWord.findMany({
      where: { isActive: true },
      select: { word: true },
    });
  }

  private assertNotSpam(body: string): void {
    if (REPEATED_CHARACTER_PATTERN.test(body)) {
      throw new BadRequestException('SPAM_DETECTED');
    }

    const tokens = body.toLowerCase().split(/\s+/).filter(Boolean);
    const counts = new Map<string, number>();

    for (const token of tokens) {
      const count = (counts.get(token) ?? 0) + 1;
      counts.set(token, count);

      if (token.length > 2 && count >= 8) {
        throw new BadRequestException('SPAM_DETECTED');
      }
    }

    const linkCount = body.split(/\s+/).filter((part) => URL_PATTERN.test(part))
      .length;

    if (linkCount > 3) {
      throw new BadRequestException('SPAM_DETECTED');
    }
  }

}
