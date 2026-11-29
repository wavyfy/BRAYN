import { Injectable } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { commerceProducts } from '../../database/schema/commerce-products';
import { commerceProductVariants } from '../../database/schema/commerce-product-variants';
import { DatabaseService } from '../../database/database.service';
import type { IntegrationProvider } from '../integration/dto/connect-integration.schema';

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

/**
 * A fixed, locale-independent row-lock order, so concurrent batches that share rows cannot deadlock. Anything else that
 * locks several of these rows (shop/redact erasure) must use the same order.
 */
const byExternalId = (a: { externalId: string }, b: { externalId: string }) =>
  a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0;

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
