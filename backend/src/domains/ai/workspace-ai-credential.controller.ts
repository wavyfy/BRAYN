import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Param, Patch, Post, Put, UseGuards, type CanActivate } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ZodValidationPipe } from '../../common/api/zod-validation.pipe';
import { NotFoundError } from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';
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
 * BYOK off: the key endpoints do not exist — no key is accepted or sent to the provider, and no BYOK table is read.
 * Revoke is the one exception (not guarded), so an owner can still delete a key stored before the flag was turned off.
 */
@Injectable()
export class ByokEnabledGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(): boolean {
    if (this.config.get('BRAYN_BYOK_ENABLED', { infer: true }) !== 'true') {
      throw new NotFoundError('AI provider settings are not enabled on this deployment.');
    }
    return true;
  }
}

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
  @UseGuards(ByokEnabledGuard)
  async status(@Param('workspaceId') workspaceId: string) {
    const manage = canManage();
    const status = await this.credentials.status(workspaceId, manage);
    return manage ? { ...status, usage: await this.usage.today(workspaceId) } : status;
  }

  /** Checks a key without saving it. Bounded per user in PostgreSQL (WorkspaceAiCredentialService.consumeCheck) and by the `ai` tier. */
  @Post('validate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ByokEnabledGuard)
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async validate(@Body(new ZodValidationPipe(saveAiCredentialSchema)) body: SaveAiCredentialInput) {
    await this.credentials.validate(RequestContext.get()?.actorUserId, body.apiKey, body.model);
    return { valid: true };
  }

  /** Save or replace the workspace key (validated first). */
  @Put()
  @UseGuards(ByokEnabledGuard)
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async save(@Param('workspaceId') workspaceId: string, @Body(new ZodValidationPipe(saveAiCredentialSchema)) body: SaveAiCredentialInput) {
    return this.credentials.save(workspaceId, RequestContext.get()?.actorUserId, body.apiKey, body.model);
  }

  @Patch()
  @UseGuards(ByokEnabledGuard)
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async setModel(@Param('workspaceId') workspaceId: string, @Body(new ZodValidationPipe(setAiModelSchema)) body: SetAiModelInput) {
    return this.credentials.setModel(workspaceId, RequestContext.get()?.actorUserId, body.model);
  }

  /** Works whatever the flag: deleting stored ciphertext must never be blocked. */
  @Delete()
  @RequireWorkspaceRole('owner', 'admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(@Param('workspaceId') workspaceId: string) {
    await this.credentials.revoke(workspaceId);
  }
}
