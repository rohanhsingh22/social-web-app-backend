import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { ModerationService } from './moderation.service';

describe('ModerationService', () => {
  const createService = () => {
    const prisma = {
      bannedWord: {
        findMany: jest.fn(),
      },
    } as unknown as PrismaService;

    return {
      service: new ModerationService(prisma),
      prisma,
    };
  };

  it('allows ordinary messages', async () => {
    const { service, prisma } = createService();
    jest.mocked(prisma.bannedWord.findMany).mockResolvedValue([]);

    await expect(service.assertMessageAllowed('hello friends')).resolves.toBeUndefined();
  });

  it('rejects active banned words', async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.bannedWord.findMany)
      .mockResolvedValue([{ word: 'blocked' }] as never);

    await expect(service.assertMessageAllowed('this is blocked')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('rejects obvious repeated-token spam', async () => {
    const { service } = createService();

    await expect(
      service.assertMessageAllowed('spam spam spam spam spam spam spam spam'),
    ).rejects.toThrow(BadRequestException);
  });

  it('masks whole words, preserving punctuation and unmatched text', async () => {
    const { service, prisma } = createService();
    const findMany = jest.mocked(prisma.bannedWord.findMany);
    findMany.mockResolvedValue([{ word: ' sex ' }, { word: 'a.b' }, { word: 'café' }] as never);
    await expect(service.moderateChatText('Sex, sexual, sex! A.B axb café.'))
      .resolves.toBe('***, sexual, ***! ** axb ****.');
    expect(findMany).toHaveBeenCalledWith({ where: { isActive: true }, select: { word: true } });
  });

  it('masks overlapping phrases without exposing the part beyond a shorter match', async () => {
    const { service, prisma } = createService();
    jest.mocked(prisma.bannedWord.findMany).mockResolvedValue([
      { word: 'bad' }, { word: 'bad word' }, { word: 'word here' },
    ] as never);
    await expect(service.moderateChatText('A bad word here!')).resolves.toBe('A ***********!');
  });

  it('still rejects spam in chat before masking', async () => {
    const { service } = createService();
    await expect(service.moderateChatText('www.a www.b www.c www.d')).rejects.toThrow('SPAM_DETECTED');
  });
});
