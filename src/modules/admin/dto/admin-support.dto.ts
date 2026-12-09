import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsString, IsUUID, Length, Max, Min, ValidateIf } from 'class-validator';

export class GrantRewardDto {
  @IsIn(['coins', 'item'])
  kind!: 'coins' | 'item';

  @ValidateIf((dto: GrantRewardDto) => dto.kind === 'coins')
  @IsInt()
  @Min(1)
  @Max(1000)
  amount?: number;

  @ValidateIf((dto: GrantRewardDto) => dto.kind === 'item')
  @IsString()
  @Length(1, 120)
  itemId?: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(1, 500)
  reason!: string;

  @IsUUID('4')
  requestId!: string;
}

export class RemoveHomeParticipantDto {
  @IsUUID('4')
  homeId!: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(1, 500)
  reason!: string;
}

export class RetryCleanupJobDto {
  @IsString()
  @Length(1, 60)
  queue!: string;

  @IsString()
  @Length(1, 200)
  jobId!: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(1, 500)
  reason!: string;
}
