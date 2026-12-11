import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { ZodValidationPipe } from '../../common/api/zod-validation.pipe';
import { RequestContext } from '../../common/logging/request-context';
import { RateLimitTier } from '../../common/rate-limit/rate-limit.decorator';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';
import { RequireWorkspaceRole } from '../workspace/require-workspace-role.decorator';
import { saveAiCredentialSchema, setAiModelSchema, type SaveAiCredentialInput, type SetAiModelInput } from './dto/ai-provider.schema';
import { WorkspaceAiCredentialService } from './workspace-ai-credential.service';
import { WorkspaceAiUsageService } from './workspace-ai-usage.service';

const canManage = () => {
  const role = RequestContext.get()?.actorRole;
  return role === 'owner' || role === 'admin';
};

/**
 * Settings → AI provider (BYOK). Every member may read whether AI is available (so the UI can switch AI features
 * off); only owners/admins see the key hint and manage the key. No response ever contains the key itself.
 */
@Controller('workspaces/:workspaceId/ai-provider')
@UseGuards(WorkspaceMembershipGuard)
export class WorkspaceAiCredentialController {
  constructor(
    private readonly credentials: WorkspaceAiCredentialService,
    private readonly usage: WorkspaceAiUsageService,
  ) {}

  @Get()
  async status(@Param('workspaceId') workspaceId: string) {
    const manage = canManage();
    const status = await this.credentials.status(workspaceId, manage);
    return manage ? { ...status, usage: await this.usage.today(workspaceId) } : status;
  }

  /** Checks a key without saving it. Bounded per user in PostgreSQL (WorkspaceAiCredentialService.consumeCheck) and by the `ai` tier. */
  @Post('validate')
  @HttpCode(HttpStatus.OK)
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async validate(@Body(new ZodValidationPipe(saveAiCredentialSchema)) body: SaveAiCredentialInput) {
    await this.credentials.validate(RequestContext.get()?.actorUserId, body.apiKey, body.model);
    return { valid: true };
  }

  /** Save or replace the workspace key (validated first). */
  @Put()
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async save(@Param('workspaceId') workspaceId: string, @Body(new ZodValidationPipe(saveAiCredentialSchema)) body: SaveAiCredentialInput) {
    return this.credentials.save(workspaceId, RequestContext.get()?.actorUserId, body.apiKey, body.model);
  }

  @Patch()
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async setModel(@Param('workspaceId') workspaceId: string, @Body(new ZodValidationPipe(setAiModelSchema)) body: SetAiModelInput) {
    return this.credentials.setModel(workspaceId, RequestContext.get()?.actorUserId, body.model);
  }

  @Delete()
  @RequireWorkspaceRole('owner', 'admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(@Param('workspaceId') workspaceId: string) {
    await this.credentials.revoke(workspaceId);
  }
}
