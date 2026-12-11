import type { INestApplication } from '@nestjs/common';

/**
 * doc 29 §6 — REST API is versioned under /api/v1. Liveness (`health`) and recovery readiness (`health/ready`, doc 33)
 * stay unversioned: infrastructure probes, not business APIs. Shared by main.ts and the HTTP tests.
 */
export function applyGlobalPrefix(app: INestApplication): void {
  app.setGlobalPrefix('api/v1', { exclude: ['health', 'health/ready'] });
}
