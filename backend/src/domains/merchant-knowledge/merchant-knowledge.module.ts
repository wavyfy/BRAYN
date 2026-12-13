import { Module } from '@nestjs/common';
import { WorkspaceModule } from '../workspace/workspace.module';
import { MerchantKnowledgeService } from './merchant-knowledge.service';
import { MerchantKnowledgeController } from './merchant-knowledge.controller';
import { MerchantKnowledgeDocumentController } from './merchant-knowledge-document.controller';
import { MerchantKnowledgeDocumentService } from './merchant-knowledge-document.service';

/**
 * Owns: merchant knowledge, business policies, context composition,
 * retrieval, grounding, knowledge indexing, AI context preparation.
 * See: "13. BRAYN Merchant Knowledge & Policy Store"
 *
 * Phase 1 (doc19 Phase 10): merchant-authored knowledge/policy entries,
 * plus uploaded PDF/DOCX/TXT/Markdown knowledge documents (extract, then
 * discard; see MerchantKnowledgeDocumentService),
 * with versioning and structured-lookup retrieval only — see
 * MerchantKnowledgeService's doc comment for what's deferred (upload/
 * ingestion pipeline, AI context wiring).
 *
 * Imports WorkspaceModule for WorkspaceMembershipGuard rather than
 * duplicating the tenant-isolation/authorization boundary.
 */
@Module({
  imports: [WorkspaceModule],
  controllers: [MerchantKnowledgeController, MerchantKnowledgeDocumentController],
  providers: [MerchantKnowledgeService, MerchantKnowledgeDocumentService],
  exports: [MerchantKnowledgeService, MerchantKnowledgeDocumentService],
})
export class MerchantKnowledgeModule {}
