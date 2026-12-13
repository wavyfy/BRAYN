import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { NotFoundError, ServiceUnavailableError } from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';
import type { DatabaseService } from '../../database/database.service';
import { MerchantKnowledgeDocumentService } from './merchant-knowledge-document.service';

/** Flag off: nothing may touch the knowledge tables, which may not exist yet. */
describe('MerchantKnowledgeDocumentService with documents disabled', () => {
  const database = {
    get client(): never {
      throw new Error('database must not be used');
    },
  } as unknown as DatabaseService;
  const service = new MerchantKnowledgeDocumentService(database, { get: () => 'false' } as unknown as ConfigService<Env, true>);

  it('refuses a third concurrent parse before touching the database', async () => {
    const busy = new MerchantKnowledgeDocumentService(database, { get: () => 'true' } as unknown as ConfigService<Env, true>);
    Object.assign(busy, { parsing: 2 });
    await expect(busy.upload('w', 'u', 'a.txt', Buffer.from('hello'))).rejects.toThrow(ServiceUnavailableError);
  });

  it('refuses uploads and returns no search hits', async () => {
    await expect(service.upload('w', 'u', 'a.txt', Buffer.from('hello'))).rejects.toThrow(NotFoundError);
    await expect(service.search('w', 'refund policy')).resolves.toEqual([]);
  });
});
