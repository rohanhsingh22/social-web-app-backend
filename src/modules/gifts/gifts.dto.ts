import {
  IsBoolean,
  IsIn,
  IsString,
  IsUUID,
  Matches,
  ValidateIf,
} from "class-validator";
import { GIFT_CATALOG, GIFT_SOURCES } from "./gift-catalog";

export class SendGiftDto {
  @IsString()
  @Matches(/^HT-[A-Z0-9]{8}$/i)
  recipientPublicId!: string;

  @IsUUID("4")
  requestId!: string;

  @IsIn(GIFT_CATALOG.map(({ key }) => key))
  giftKey!: string;

  @IsIn(GIFT_SOURCES)
  source!: (typeof GIFT_SOURCES)[number];

  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  sourceId?: string;
}

export class GiftPrivacyDto {
  @IsBoolean()
  showGiftTotals!: boolean;
}
