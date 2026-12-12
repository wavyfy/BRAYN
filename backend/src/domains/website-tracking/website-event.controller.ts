import { Body, Controller, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public } from '../../common/auth/public.decorator';
import { SkipRateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/api/zod-validation.pipe';
import { ValidationError } from '../../common/errors/app-error';
import { WebsiteEventIngestService } from './website-event-ingest.service';
import { ingestWebsiteEventSchema, MAX_CLOCK_SKEW_MS, MAX_EVENT_AGE_MS, type IngestWebsiteEventInput } from './dto/ingest-website-event.schema';

/**
 * Website Behaviour event intake (doc06/doc20 "Website Tracking").
 * `@Public()` — the tracking client runs in a storefront visitor's
 * browser, cross-origin from BRAYN's own API, with no Clerk session;
 * per-request authenticity is the write key plus the storefront origin
 * allowlist (see `WebsiteEventIngestService`), not Clerk. `@SkipRateLimit()`
 * because the global guard's shared per-IP public tier (20/window) would
 * throttle real shoppers — this route enforces its own per-IP and
 * per-workspace limits inside `WebsiteEventIngestService` instead.
 *
 * Deliberately CORS-header-free: the tracking SDK
 * (`frontend/public/tracking.js`) only ever sends CORS-"simple"
 * requests — no custom headers, a `text/plain` body, the write key in
 * the query string rather than a header — so a browser never issues a
 * CORS preflight for this route, and the app's global `enableCors()`
 * origin allowlist (locked to `FRONTEND_URL` for the authenticated API)
 * never needs loosening for arbitrary merchant storefront origins. A
 * CORS-simple cross-origin POST is always sent regardless of response
 * headers; the SDK never reads the response (`sendBeacon` can't, and
 * its `fetch` fallback doesn't try), so an unreadable/opaque response
 * is fine and no `Access-Control-Allow-Origin` header is needed here.
 *
 * The body may arrive as `application/json` (direct API callers —
 * tests, server-to-server) or as text (the SDK's `text/plain` Blob,
 * chosen specifically to keep `sendBeacon`/`fetch` CORS-simple) — both
 * are normalized before validation.
 */
/** A pixel event is a handful of short fields (payload <= 4096 bytes + ids); anything bigger is not one. */
const MAX_PIXEL_BODY_CHARS = 8192;

@Controller('workspaces/:workspaceId/website-events')
export class WebsiteEventController {
  constructor(private readonly websiteEventIngestService: WebsiteEventIngestService) {}

  @Public()
  @SkipRateLimit()
  @Post()
  @HttpCode(HttpStatus.OK)
  async ingest(
    @Param('workspaceId') workspaceId: string,
    @Query('key') writeKey: string | undefined,
    @Req() request: FastifyRequest,
    @Body() rawBody: unknown,
  ) {
    const parsed = typeof rawBody === 'string' ? this.parseJson(rawBody) : rawBody;
    const body = new ZodValidationPipe(ingestWebsiteEventSchema).transform(parsed) as IngestWebsiteEventInput;

    return this.websiteEventIngestService.ingest(workspaceId, body, {
      writeKey: writeKey ?? null,
      origin: requestOrigin(request),
      ip: request.ip,
    });
  }

  /**
   * The Shopify web pixel's endpoint. Same event body as `ingest` plus the pixel's `token`, which travels in the BODY,
   * never the URL: query strings end up in proxy/CDN access logs and browser tooling, bodies do not. The request is
   * CORS-simple (text/plain, no custom headers) so no preflight is ever needed, and the response carries
   * `Access-Control-Allow-Origin: *` so the sandboxed `fetch` can complete — safe because the route is authenticated
   * by the body token alone, never by cookies or ambient credentials. The global CORS plugin would otherwise answer
   * with the dashboard origin and credentials, which a sandboxed (opaque-origin) pixel could not use.
   *
   * The token is a public, revocable ingest credential, NOT proof that Shopify produced an event: anyone who has read
   * the pixel's settings can send events for that workspace. Events are therefore stored marked unverified.
   */
  @Public()
  @SkipRateLimit()
  @Post('pixel')
  @HttpCode(HttpStatus.OK)
  async ingestPixel(
    @Param('workspaceId') workspaceId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Body() rawBody: unknown,
  ) {
    reply.header('access-control-allow-origin', '*');
    reply.removeHeader('access-control-allow-credentials');
    reply.header('cache-control', 'no-store');

    // The cap applies to the serialized size whatever the content type: an application/json object body is otherwise
    // only bounded by the server-wide body limit.
    const size = typeof rawBody === 'string' ? rawBody.length : typeof rawBody === 'object' && rawBody !== null ? JSON.stringify(rawBody).length : 0;
    if (size > MAX_PIXEL_BODY_CHARS) {
      throw new ValidationError('Request body is too large.');
    }
    const parsed = typeof rawBody === 'string' ? this.parseJson(rawBody) : rawBody;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ValidationError('Request body must be a JSON object.');
    }
    const { token, ...event } = parsed as Record<string, unknown>;
    // Shopify stamps events with the visitor's device clock, so a skewed clock must not lose the event: an
    // out-of-window `occurredAt` is dropped and the server's receipt time is used instead (a malformed one still fails).
    const claimed = typeof event.occurredAt === 'string' ? Date.parse(event.occurredAt) : Number.NaN;
    if (!Number.isNaN(claimed) && (claimed - Date.now() > MAX_CLOCK_SKEW_MS || claimed - Date.now() < -MAX_EVENT_AGE_MS)) {
      delete event.occurredAt;
    }
    const body = new ZodValidationPipe(ingestWebsiteEventSchema).transform(event) as IngestWebsiteEventInput;
    return this.websiteEventIngestService.ingestPixel(workspaceId, body, { pixelToken: typeof token === 'string' ? token : null, ip: request.ip });
  }

  private parseJson(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      throw new ValidationError('Request body is not valid JSON.');
    }
  }
}

/** Browsers send `Origin` on every cross-origin POST (beacon included); `Referer` is the fallback. Null when neither parses. */
function requestOrigin(request: FastifyRequest): string | null {
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin !== 'null') return origin;

  const referer = request.headers.referer;
  if (typeof referer !== 'string') return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}
