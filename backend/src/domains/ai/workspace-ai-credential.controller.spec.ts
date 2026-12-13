import type { ConfigService } from '@nestjs/config';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';
import { NotFoundError } from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';
import { ByokEnabledGuard, WorkspaceAiCredentialController } from './workspace-ai-credential.controller';

const guard = (value: string | undefined) => new ByokEnabledGuard({ get: () => value } as unknown as ConfigService<Env, true>);

describe('ByokEnabledGuard', () => {
  it('covers every AI provider endpoint except revoke, which runs after membership checks', () => {
    const proto = WorkspaceAiCredentialController.prototype;
    for (const method of [proto.status, proto.validate, proto.save, proto.setModel]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, method)).toContain(ByokEnabledGuard);
    }
    // Revoke stays available with the flag off so stored ciphertext can always be deleted.
    expect(Reflect.getMetadata(GUARDS_METADATA, proto.revoke) ?? []).not.toContain(ByokEnabledGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, WorkspaceAiCredentialController)).toEqual([WorkspaceMembershipGuard]);
  });

  it('refuses unless the flag is exactly "true"', () => {
    for (const value of [undefined, 'false', 'TRUE', '1']) expect(() => guard(value).canActivate()).toThrow(NotFoundError);
    expect(guard('true').canActivate()).toBe(true);
  });
});
