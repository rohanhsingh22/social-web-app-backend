import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { envelope } from '@app/common/api-response';
import { Throttle } from '@nestjs/throttler';
import { AdminOpsService } from './admin-ops.service';
import { AdminAuditService } from './auth/admin-audit.service';
import { AdminSupportService } from './admin-support.service';
import { AdminAuthGuard, type AdminRequestUser } from './auth/admin-auth.guard';
import { AdminPermissionsGuard } from './auth/admin-permissions.guard';
import { CurrentAdmin } from './auth/current-admin.decorator';
import { RequirePermissions } from './auth/require-permissions.decorator';
import {
  GrantRewardDto,
  RemoveHomeParticipantDto,
  RetryCleanupJobDto,
} from './dto/admin-support.dto';

@Controller('admin')
@UseGuards(AdminAuthGuard, AdminPermissionsGuard)
export class AdminSupportController {
  constructor(
    private readonly support: AdminSupportService,
    private readonly ops: AdminOpsService,
    private readonly audit: AdminAuditService,
  ) {}

  @Post('ops/retry-cleanup-job')
  @RequirePermissions('ops.retry')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async retryCleanupJob(
    @CurrentAdmin() admin: AdminRequestUser,
    @Body() body: RetryCleanupJobDto,
  ) {
    const result = await this.ops.retryFailedJob(body.queue, body.jobId, () =>
      this.audit.log({
        actorId: admin.id,
        actorRole: admin.role,
        action: 'ops.retry_job_requested',
        targetType: 'cleanup_job',
        targetId: body.jobId,
        reason: body.reason,
        metadata: { queue: body.queue },
      }),
    );
    return envelope(result);
  }

  @Get('users/:id/economy')
  @RequirePermissions('economy.read')
  async economy(@Param('id', ParseUUIDPipe) id: string) {
    return envelope(await this.support.economy(id));
  }

  @Get('economy/reward-catalog')
  @RequirePermissions('economy.grant')
  async rewardCatalog() {
    return envelope(await this.support.rewardCatalog());
  }

  @Post('users/:id/rewards')
  @RequirePermissions('economy.grant')
  async grantReward(
    @CurrentAdmin() admin: AdminRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: GrantRewardDto,
  ) {
    return envelope(await this.support.grantReward(admin, id, body));
  }

  @Get('users/:id/home')
  @RequirePermissions('home.support')
  async home(@Param('id', ParseUUIDPipe) id: string) {
    return envelope(await this.support.home(id));
  }

  @Post('users/:id/home/remove-participant')
  @RequirePermissions('home.support')
  async removeParticipant(
    @CurrentAdmin() admin: AdminRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RemoveHomeParticipantDto,
  ) {
    return envelope(
      await this.support.removeHomeParticipant(
        admin,
        id,
        body.homeId,
        body.reason,
      ),
    );
  }
}
