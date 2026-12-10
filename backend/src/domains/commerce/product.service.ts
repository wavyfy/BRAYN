import { Injectable } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { commerceProducts } from '../../database/schema/commerce-products';
import { commerceProductVariants } from '../../database/schema/commerce-product-variants';
import { DatabaseService } from '../../database/database.service';
import type { IntegrationProvider } from '../integration/dto/connect-integration.schema';
import { ERASURE_LOCK_BUDGET_MS, LockBudget, lockWithin } from '../../database/lock-wait';

export interface NormalizedVariant {
  externalId: string;
  sku: string | null;
  price: string | null;
  inventoryQuantity: number | null;
  sourceUpdatedAt: Date | null;
}

/** A provider's product record, already mapped into BRAYN's shape (doc 06 — Normalization output). */
export interface NormalizedProduct {
  externalId: string;
  title: string;
  sourceUpdatedAt: Date | null;
  variants: NormalizedVariant[];
}

const DEFAULT_LIST_LIMIT = 20;

/**
 * ON CONFLICT condition: write only if the stored row has no source version, or the incoming one is at least as new
 * (providers guarantee no webhook order). Stricter than orders' NOT_STALE: a missing or unparseable incoming version
 * compares as NULL, so it can neither overwrite a versioned row nor erase its version. Equal versions still write, so
 * retries and re-imports re-apply.
 */
const notOlder = (table: 'commerce_products' | 'commerce_product_variants') =>
  sql.raw(`${table}.source_updated_at IS NULL OR excluded.source_updated_at >= ${table}.source_updated_at`);

/** A fixed, locale-independent row-lock order, so concurrent product batches that share rows cannot deadlock. */
const byExternalId = (a: { externalId: string }, b: { externalId: string }) =>
  a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0;

/**
 * Orders product writes against Shopify shop/redact erasure of one integration. A product write holds its product rows
 * while it writes variants; erasure deletes variants before products. Row locks cannot order the two, because erasure
 * cannot lock a product that is created after it starts. So writes take this shared (they do not block each other) and
 * erasure takes it exclusive, each before its first row lock, so the two never hold catalog rows at the same time.
 * It orders them only: it does not stop a write that runs after an erasure from storing data again.
 *
 * A write waits only a bounded time: each waiter holds a pooled connection, so unbounded waits for one store's erasure
 * could starve every tenant. On timeout the write fails (55P03) and the caller's retry/backoff applies.
 */
const catalogLockKey = (integrationId: string) => `catalog-erasure:${integrationId}`;
export const CATALOG_LOCK_WAIT_MS = 5_000;
export async function lockCatalogForWrite(tx: Pick<DatabaseService['client'], 'execute'>, integrationId: string, waitMs: number) {
  await tx.execute(sql`select set_config('lock_timeout', ${`${waitMs}ms`}, true)`);
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${catalogLockKey(integrationId)}, 0))`);
  await tx.execute(sql`set local lock_timeout to default`); // the limit is for this lock only, not later row locks
}
/** Bounded like every erasure lock: a busy catalog throws LockBusyError (503) with nothing written; the caller retries. */
export const lockCatalogForErasure = (
  tx: Pick<DatabaseService['client'], 'execute'>,
  integrationId: string,
  limit: number | LockBudget = ERASURE_LOCK_BUDGET_MS,
) => lockWithin(tx, limit, 'catalog-erasure', () => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${catalogLockKey(integrationId)}, 0))`));

export interface ProductVariantListItem {
  id: string;
  sku: string | null;
  price: string | null;
  inventoryQuantity: number | null;
}

export interface ProductListItem {
  id: string;
  title: string;
  variants: ProductVariantListItem[];
}

export interface ProductListPage {
  products: ProductListItem[];
  page: number;
  limit: number;
  hasMore: boolean;
}

/**
 * Owns normalized commerce product/variant records (doc 22 — Commerce data
 * area). Consumed by Integration's import/webhook pipeline; never the
 * reverse (doc 06 — Integration produces, the owning domain stores).
 */
@Injectable()
export class ProductService {
  /** How long a write waits behind an erasure; a property so a test can hold an erasure open for longer. */
  catalogLockWaitMs = CATALOG_LOCK_WAIT_MS;

  constructor(private readonly database: DatabaseService) {}

  /**
   * Inserts or updates products (keyed on workspace+provider+externalId)
   * and their variants (same key shape) — doc 20 Idempotency: repeated
   * imports/reconciliation must not create duplicates. Variants are
   * linked to their parent product via the ids `products` upsert returns,
   * not the input order, so this is safe to call with partial re-imports.
   *
   * One transaction: the product upsert locks every conflicting row until commit (even rows the version condition
   * rejects), so writers of the same product run one after another and cannot interleave their variant writes. A
   * rejected (older) product is not returned, so its variants are skipped with it.
   */
  async upsertMany(
    workspaceId: string,
    integrationId: string,
    provider: IntegrationProvider,
    products: NormalizedProduct[],
  ): Promise<{ productsWritten: number; variantsWritten: number }> {
    if (products.length === 0) {
      return { productsWritten: 0, variantsWritten: 0 };
    }

    return this.database.transaction(async (db) => {
      await lockCatalogForWrite(db, integrationId, this.catalogLockWaitMs); // before any row lock
      const productRows = await db
        .insert(commerceProducts)
        .values(
          [...products].sort(byExternalId).map((product) => ({
            workspaceId,
            integrationId,
            provider,
            externalId: product.externalId,
            title: product.title,
            sourceUpdatedAt: product.sourceUpdatedAt,
          })),
        )
        .onConflictDoUpdate({
          target: [commerceProducts.workspaceId, commerceProducts.provider, commerceProducts.externalId],
          set: {
            title: sql`excluded.title`,
            sourceUpdatedAt: sql`excluded.source_updated_at`,
            updatedAt: new Date(),
          },
          setWhere: notOlder('commerce_products'),
        })
        .returning({ id: commerceProducts.id, externalId: commerceProducts.externalId });

      const productIdByExternalId = new Map(productRows.map((row) => [row.externalId, row.id]));

      const variantValues = products.flatMap((product) => {
        const productId = productIdByExternalId.get(product.externalId);
        if (!productId) {
          return [];
        }
        return product.variants.map((variant) => ({
          workspaceId,
          integrationId,
          provider,
          productId,
          ...variant,
        }));
      });

      if (variantValues.length > 0) {
        await db
          .insert(commerceProductVariants)
          .values(variantValues.sort(byExternalId))
          .onConflictDoUpdate({
            target: [
              commerceProductVariants.workspaceId,
              commerceProductVariants.provider,
              commerceProductVariants.externalId,
            ],
            set: {
              sku: sql`excluded.sku`,
              price: sql`excluded.price`,
              inventoryQuantity: sql`excluded.inventory_quantity`,
              sourceUpdatedAt: sql`excluded.source_updated_at`,
              updatedAt: new Date(),
            },
            setWhere: notOlder('commerce_product_variants'),
          });
      }

      return { productsWritten: products.length, variantsWritten: variantValues.length };
    });
  }

  /**
   * Tenant-scoped product discovery read (doc19 Phase 13 Sales Agent —
   * "Product discovery"; unblocks the tool gap documented in
   * `SalesAgentService`'s own doc comment). Read-only — never called by
   * the ingestion pipeline (doc 06 — Integration produces, this domain
   * stores; this method just lets something else read what's already
   * stored). Same list/search/pagination shape as
   * `CustomerIntelligenceService.listCustomers` (search title via
   * `ilike`, `limit + 1` over-fetch to detect `hasMore`, batch-enrich the
   * page after) — no new pattern invented.
   *
   * `search` matches product `title` only — the one text field the
   * schema actually has (no description/tags/category exist to search).
   * Variants are always included per product (id/sku/price/
   * inventoryQuantity) since product discovery without price is not
   * useful; fetched in one batched query scoped to the returned page's
   * product ids, not per-product.
   */
  async list(workspaceId: string, options: { search?: string; page?: number; limit?: number } = {}): Promise<ProductListPage> {
    const page = Math.max(1, options.page ?? 1);
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;

    const rows = await this.database.client
      .select({ id: commerceProducts.id, title: commerceProducts.title })
      .from(commerceProducts)
      .where(and(eq(commerceProducts.workspaceId, workspaceId), options.search ? ilike(commerceProducts.title, `%${options.search}%`) : undefined))
      .orderBy(desc(commerceProducts.createdAt))
      .limit(limit + 1)
      .offset((page - 1) * limit);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    if (pageRows.length === 0) {
      return { products: [], page, limit, hasMore: false };
    }

    const productIds = pageRows.map((row) => row.id);
    const variantRows = await this.database.client
      .select({
        id: commerceProductVariants.id,
        productId: commerceProductVariants.productId,
        sku: commerceProductVariants.sku,
        price: commerceProductVariants.price,
        inventoryQuantity: commerceProductVariants.inventoryQuantity,
      })
      .from(commerceProductVariants)
      .where(and(eq(commerceProductVariants.workspaceId, workspaceId), inArray(commerceProductVariants.productId, productIds)));

    const variantsByProductId = new Map<string, ProductVariantListItem[]>();
    for (const variant of variantRows) {
      const list = variantsByProductId.get(variant.productId) ?? [];
      list.push({ id: variant.id, sku: variant.sku, price: variant.price, inventoryQuantity: variant.inventoryQuantity });
      variantsByProductId.set(variant.productId, list);
    }

    return {
      products: pageRows.map((row) => ({ id: row.id, title: row.title, variants: variantsByProductId.get(row.id) ?? [] })),
      page,
      limit,
      hasMore,
    };
  }

  /** This workspace/provider's current `sourceUpdatedAt` for each existing product externalId (doc 06/20 — Reconciliation: detect missing/changed records before repairing; variant-level drift isn't tracked separately). Absent from the map means no such row exists yet. */
  async findExistingUpdatedAt(
    workspaceId: string,
    provider: IntegrationProvider,
    externalIds: string[],
  ): Promise<Map<string, Date | null>> {
    if (externalIds.length === 0) {
      return new Map();
    }

    const rows = await this.database.client
      .select({ externalId: commerceProducts.externalId, sourceUpdatedAt: commerceProducts.sourceUpdatedAt })
      .from(commerceProducts)
      .where(
        and(
          eq(commerceProducts.workspaceId, workspaceId),
          eq(commerceProducts.provider, provider),
          inArray(commerceProducts.externalId, externalIds),
        ),
      );

    return new Map(rows.map((row) => [row.externalId, row.sourceUpdatedAt]));
  }
}
