import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeUploadUiEnabled } from './knowledge-upload-ui';

afterEach(() => vi.unstubAllEnvs());

describe('knowledgeUploadUiEnabled', () => {
  it('is on only for exactly "true"', () => {
    for (const value of ['', '1', 'TRUE', 'false']) {
      vi.stubEnv('BRAYN_KNOWLEDGE_UPLOAD_UI', value);
      expect(knowledgeUploadUiEnabled()).toBe(false);
    }
    vi.stubEnv('BRAYN_KNOWLEDGE_UPLOAD_UI', 'true');
    expect(knowledgeUploadUiEnabled()).toBe(true);
  });
});
