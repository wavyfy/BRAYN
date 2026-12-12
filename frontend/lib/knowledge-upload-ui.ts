/**
 * Document upload and listing need the knowledge-documents API, which exists only in the unmerged backend of #68.
 * Off (default), the knowledge page and analyst copy are unchanged and no document endpoint is called.
 * Server-side only; set BRAYN_KNOWLEDGE_UPLOAD_UI=true to turn it on. Independent of BRAYN_BYOK_UI.
 */
export function knowledgeUploadUiEnabled(): boolean {
  return process.env.BRAYN_KNOWLEDGE_UPLOAD_UI === 'true';
}
