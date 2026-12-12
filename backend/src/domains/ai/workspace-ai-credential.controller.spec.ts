import type { ConfigService } from '@nestjs/config';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';
import { NotFoundError } from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';
import { ByokEnabledGuard, WorkspaceAiCredentialController } from './workspace-ai-credential.controller';

const guard = (value: string | undefined) => new ByokEnabledGuard({ get: () => value } as unknown as ConfigService<Env, true>);

describe('ByokEnabledGuard', () => {
  it('covers every AI provider endpoint', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, WorkspaceAiCredentialController)).toContain(ByokEnabledGuard);
  });

  it('refuses unless the flag is exactly "true"', () => {
    for (const value of [undefined, 'false', 'TRUE', '1']) expect(() => guard(value).canActivate()).toThrow(NotFoundError);
    expect(guard('true').canActivate()).toBe(true);
  });
});
