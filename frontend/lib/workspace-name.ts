/** Matches the API contract (createWorkspaceSchema / rename): 1 to 200 characters. Whitespace-only is not a name. */
export const WORKSPACE_NAME_MAX = 200;

/** Returns a message for an invalid name, or null when the trimmed name is acceptable. */
export function validateWorkspaceName(raw: string): string | null {
  const name = raw.trim();
  if (name.length === 0) return 'Enter a workspace name.';
  if (name.length > WORKSPACE_NAME_MAX) return `Use ${WORKSPACE_NAME_MAX} characters or fewer.`;
  return null;
}
