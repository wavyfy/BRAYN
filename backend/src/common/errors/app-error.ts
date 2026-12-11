import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from './error-codes';

/**
 * Base class for BRAYN's own domain-thrown errors. Carries a stable
 * `code` (see error-codes.ts) that survives independently of the HTTP
 * status, so clients and logs can key off it directly.
 */
export abstract class AppError extends HttpException {
  protected constructor(
    public readonly code: ErrorCode,
    message: string,
    status: HttpStatus,
    /** Optional non-sensitive, machine-readable context sent as `error.details` (e.g. `{ mergedIntoId }`). */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, status);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'The request is invalid.') {
    super(ErrorCode.VALIDATION_ERROR, message, HttpStatus.BAD_REQUEST);
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message = 'Authentication is required.') {
    super(ErrorCode.UNAUTHENTICATED, message, HttpStatus.UNAUTHORIZED);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'You are not authorized to perform this action.') {
    super(ErrorCode.UNAUTHORIZED, message, HttpStatus.FORBIDDEN);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'The requested resource was not found.', details?: Record<string, unknown>) {
    super(ErrorCode.NOT_FOUND, message, HttpStatus.NOT_FOUND, details);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'The request conflicts with the current state.') {
    super(ErrorCode.CONFLICT, message, HttpStatus.CONFLICT);
  }
}

/** A ConflictError raised only because the action's idempotency key was already used — lets callers tell a duplicate from an action that itself failed with a conflict. Same code, status and message as ConflictError. */
export class DuplicateActionRequestError extends ConflictError {}

export class ProviderError extends AppError {
  constructor(message = 'An upstream provider error occurred.') {
    super(ErrorCode.PROVIDER_ERROR, message, HttpStatus.BAD_GATEWAY);
  }
}

/**
 * The provider refused the stored refresh token outright (Shopify: 401 `invalid_request` — unknown, replaced, expired
 * or revoked; "don't branch on which one it was"). Final: retrying cannot succeed; the merchant must reconnect.
 */
export class CredentialRevokedError extends ProviderError {
  constructor(message = 'The provider no longer accepts this connection\'s refresh token; reconnect the store.') {
    super(message);
  }
}

/**
 * Doc14 Human Approval flow — the request is understood and permitted in
 * principle, but its risk tier requires merchant approval before it may
 * execute (doc03 rule 7 — "Write actions require stronger validation and
 * authorization"; doc05 — "An unapproved action must not execute"). Not a
 * client mistake (unlike ValidationError) and not a permission failure
 * (unlike UnauthorizedError) — 202 Accepted: the request was valid and
 * accepted, execution is simply not yet authorized.
 */
export class ApprovalRequiredError extends AppError {
  constructor(message = 'This action requires merchant approval before it can execute.') {
    super(ErrorCode.APPROVAL_REQUIRED, message, HttpStatus.ACCEPTED);
  }
}

/** Doc19 Phase 17 hardening — Rate-limit handling. Thrown by RateLimitGuard; carries no per-request detail (never echoes the caller's identity/count back) beyond the standard error envelope. */
export class RateLimitError extends AppError {
  constructor(message = 'Too many requests. Please slow down and try again shortly.') {
    super(ErrorCode.RATE_LIMITED, message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** A route that depends on configuration this deployment doesn't have — fail closed rather than run unprotected. */
export class ServiceUnavailableError extends AppError {
  constructor(message = 'This service is not available.') {
    super(ErrorCode.SERVICE_UNAVAILABLE, message, HttpStatus.SERVICE_UNAVAILABLE);
  }
}

/** BYOK: the workspace has no AI provider key. AI features stay off until an owner/admin adds one (no platform fallback). */
export class AiNotConfiguredError extends AppError {
  constructor(message = 'AI is not set up for this workspace. An owner or admin can add an AI provider key in Settings.') {
    super(ErrorCode.AI_NOT_CONFIGURED, message, HttpStatus.CONFLICT);
  }
}

/** BYOK: the provider rejected the workspace's key (invalid, revoked, expired or lacking permission). Never carries provider text, which can echo part of the key. */
export class AiCredentialInvalidError extends AppError {
  constructor(message = 'The AI provider rejected this workspace\'s API key. An owner or admin can replace it in Settings.') {
    super(ErrorCode.AI_CREDENTIAL_INVALID, message, HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

/** BYOK: the workspace's provider account is out of quota or billing credit. */
export class AiQuotaExceededError extends AppError {
  constructor(message = 'The AI provider account for this workspace has no remaining quota. Check billing with the provider.') {
    super(ErrorCode.AI_QUOTA_EXCEEDED, message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/** BYOK: BRAYN's own per-workspace usage bound (daily requests or concurrency) was reached. */
export class AiUsageLimitError extends AppError {
  constructor(message = 'This workspace has reached its AI usage limit. Try again later.') {
    super(ErrorCode.AI_USAGE_LIMIT, message, HttpStatus.TOO_MANY_REQUESTS);
  }
}
