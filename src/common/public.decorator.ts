import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ALLOW_GUEST_KEY = 'allowGuest';
export const AllowGuest = () => SetMetadata(ALLOW_GUEST_KEY, true);
