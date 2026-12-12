import { describe, expect, it } from 'vitest';
import { validateWorkspaceName, WORKSPACE_NAME_MAX } from './workspace-name';

describe('validateWorkspaceName', () => {
  it('accepts a normal name, including surrounding spaces', () => {
    expect(validateWorkspaceName('Acme Inc.')).toBeNull();
    expect(validateWorkspaceName('  Acme  ')).toBeNull();
  });
  it('rejects empty and whitespace-only names', () => {
    expect(validateWorkspaceName('')).toMatch(/Enter a workspace name/);
    expect(validateWorkspaceName('   ')).toMatch(/Enter a workspace name/);
  });
  it('rejects names over the API limit, counted after trimming', () => {
    expect(validateWorkspaceName('a'.repeat(WORKSPACE_NAME_MAX))).toBeNull();
    expect(validateWorkspaceName('a'.repeat(WORKSPACE_NAME_MAX + 1))).toMatch(/200 characters/);
    expect(validateWorkspaceName(` ${'a'.repeat(WORKSPACE_NAME_MAX)} `)).toBeNull();
  });
});
