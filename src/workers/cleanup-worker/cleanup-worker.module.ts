import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import {
  HOME_OFFER_CLEANUP_QUEUE,
  MESSAGE_CLEANUP_QUEUE,
  SESSION_CLEANUP_QUEUE,
} from '@app/common/queues';
import { FanoutModule } from '@app/realtime/fanout/fanout.module';
import { HomeOfferCleanupProcessor } from './home-offer-cleanup.processor';
import { SessionCleanupProcessor } from './session-cleanup.processor';
import { MessageCleanupProcessor } from './message-cleanup.processor';

@Module({
  imports: [
    BullModule.registerQueue({ name: SESSION_CLEANUP_QUEUE }),
    BullModule.registerQueue({ name: MESSAGE_CLEANUP_QUEUE }),
    BullModule.registerQueue({ name: HOME_OFFER_CLEANUP_QUEUE }),
    FanoutModule,
  ],
  providers: [
    SessionCleanupProcessor,
    MessageCleanupProcessor,
    HomeOfferCleanupProcessor,
  ],
})
export class CleanupWorkerModule {}
