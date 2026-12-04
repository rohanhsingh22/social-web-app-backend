import { ThoughtAudience } from '@prisma/client';
import { IsEnum, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class CreateThoughtDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  body!: string;

  @ValidateIf((_dto: unknown, value: unknown) => value !== undefined)
  @IsEnum(ThoughtAudience)
  audience?: ThoughtAudience;
}
