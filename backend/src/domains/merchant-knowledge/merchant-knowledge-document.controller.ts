import { Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ValidationError } from '../../common/errors/app-error';
import { RequestContext } from '../../common/logging/request-context';
import { RateLimitTier } from '../../common/rate-limit/rate-limit.decorator';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';
import { RequireWorkspaceRole } from '../workspace/require-workspace-role.decorator';
import { MerchantKnowledgeDocumentService } from './merchant-knowledge-document.service';
import { MAX_UPLOAD_BYTES } from './knowledge-document-parser';

/**
 * Uploaded knowledge documents. Same permission matrix as knowledge entries (doc28 "Merchant Knowledge &
 * Policies": Owner/Admin manage, every member reads). Listing returns metadata and processing status
 * only — extracted text is reachable only through AI retrieval.
 */
@Controller('workspaces/:workspaceId/knowledge-documents')
@UseGuards(WorkspaceMembershipGuard)
export class MerchantKnowledgeDocumentController {
  constructor(private readonly documents: MerchantKnowledgeDocumentService) {}

  @Get()
  async list(@Param('workspaceId') workspaceId: string) {
    this.documents.assertEnabled();
    return this.documents.list(workspaceId);
  }

  @Post()
  @RequireWorkspaceRole('owner', 'admin')
  @RateLimitTier('ai')
  async upload(@Param('workspaceId') workspaceId: string, @Req() request: FastifyRequest) {
    this.documents.assertEnabled(); // before the body is read into memory
    if (!request.isMultipart()) {
      throw new ValidationError('Send the document as multipart/form-data with one "file" field.');
    }
    let fileName: string;
    let data: Buffer;
    try {
      const file = await request.file({ limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1 } });
      if (!file || file.fieldname !== 'file') {
        throw new ValidationError('Send the document as multipart/form-data with one "file" field.');
      }
      fileName = file.filename;
      data = await file.toBuffer();
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      const code = (error as { code?: string }).code;
      if (code === 'FST_REQ_FILE_TOO_LARGE') {
        throw new ValidationError(`The file is larger than the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.`);
      }
      throw new ValidationError('The upload could not be read. Send one file as multipart/form-data.');
    }
    if (data.length === 0) {
      throw new ValidationError('The file is empty.');
    }
    return this.documents.upload(workspaceId, RequestContext.get()?.actorUserId, fileName, data);
  }

  @Delete(':documentId')
  @RequireWorkspaceRole('owner', 'admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(@Param('workspaceId') workspaceId: string, @Param('documentId', ParseUUIDPipe) documentId: string) {
    await this.documents.delete(workspaceId, documentId);
  }
}
