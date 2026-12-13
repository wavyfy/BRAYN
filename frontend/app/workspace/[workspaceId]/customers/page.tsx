import { Table, TableBody, TableHead, Th } from '@/components/ui/table';
import Link from 'next/link';
import { apiFetch, ApiError } from '@/lib/api';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { LinkButton } from '@/components/ui/link-button';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { Avatar } from '@/components/ui/avatar';
import { EmptyState } from '@/components/ui/empty-state';
import { Metric, MetricStrip } from '@/components/ui/metric';
import { ChevronRightIcon, CustomersIcon, SearchIcon } from '@/components/ui/icons';

type Totals = { customersCount: number; commerce: { ordersCount: number }; openOpportunities: { total: number; byPriority: Record<string, number> } };
type CustomerListItem = { canonicalCustomerId: string; email: string | null; firstName: string | null; lastName: string | null };
type CustomerListPage = { customers: CustomerListItem[]; page: number; limit: number; hasMore: boolean };

function customerName(customer: CustomerListItem): string {
  const name = [customer.firstName, customer.lastName].filter(Boolean).join(' ');
  return name || customer.email || 'Unnamed customer';
}

/** Doc19 Phase 8 — canonical UI scope: "Customer list, Search/filter". Shows only what the list endpoint returns (identity + email). */
export default async function CustomersPage(props: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ search?: string; page?: string; erased?: string }>;
}) {
  const [params, searchParams] = await Promise.all([props.params, props.searchParams]);
  const search = (searchParams.search ?? '').trim();
  const page = Math.max(1, Math.floor(Number(searchParams.page ?? '1')) || 1);

  let result: CustomerListPage;
  try {
    const query = new URLSearchParams({ page: String(page) });
    if (search) query.set('search', search);
    result = await apiFetch(`/api/v1/workspaces/${params.workspaceId}/customers?${query.toString()}`);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${params.workspaceId}`} backLabel="Back to Workspace" />;
    }
    throw error;
  }

  // Store-wide totals above the list (the dashboard's own numbers). The list works without them, so a failure only hides the strip.
  let totals: Totals | undefined;
  if (!search && result.customers.length > 0) {
    try {
      totals = (await apiFetch(`/api/v1/workspaces/${params.workspaceId}/dashboard`)) as Totals | undefined;
    } catch {
      totals = undefined;
    }
  }

  const pageHref = (target: number) => `?${new URLSearchParams({ ...(search ? { search } : {}), page: String(target) }).toString()}`;

  return (
    <main>
      <PageHeader title="Customers" description="Every customer BRAYN has resolved across your connected sources." />

      <PageBody>
        {searchParams.erased === '1' && (
          <p role="status" className="mb-4 rounded-lg bg-success/[0.07] px-3 py-2 text-[13px] text-success ring-1 ring-inset ring-success/20">
            Customer erased. Their records and orders were permanently deleted, and their identifiers are blocked from re-import.
          </p>
        )}
        {totals?.openOpportunities && (
          <div className="mb-5">
            <MetricStrip>
              <Metric label="Customers" value={totals.customersCount} />
              <Metric label="Orders" value={totals.commerce.ordersCount} />
              <Metric label="Open opportunities" value={totals.openOpportunities.total} />
              <Metric label="Urgent" value={(totals.openOpportunities.byPriority.critical ?? 0) + (totals.openOpportunities.byPriority.high ?? 0)} hint="Critical or high priority" />
            </MetricStrip>
          </div>
        )}
        <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
          <div className="border-b border-border bg-subtle/40 px-4 py-3">
            <form method="GET" className="flex items-center gap-2" role="search">
              <div className="relative min-w-0 flex-1 sm:max-w-md">
                <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input type="search" name="search" aria-label="Search customers by email" placeholder="Search by email…" defaultValue={search} className="pl-8" />
              </div>
              <Button type="submit" variant="secondary">
                Search
              </Button>
              {search && (
                <Link href="?" className="inline-flex min-h-9 items-center whitespace-nowrap px-1 text-[13px] text-muted-foreground hover:text-foreground">
                  Clear search
                </Link>
              )}
            </form>
            <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              {/* The list API only matches the email address, so say so rather than imply name search. */}
              <p className="text-xs text-muted-foreground">Search matches email addresses only.</p>
              <p className="text-[13px] tabular-nums text-muted-foreground">
                {search ? <>Results for &ldquo;{search}&rdquo;</> : 'All customers'}
                {result.customers.length > 0 && ` · page ${page}, ${result.customers.length} shown`}
              </p>
            </div>
          </div>

          {result.customers.length === 0 ? (
            <EmptyState
              icon={<CustomersIcon />}
              title={page > 1 ? 'No more customers' : search ? 'No matches' : 'No customers yet'}
              message={
                page > 1
                  ? 'There are no customers on this page.'
                  : search
                    ? 'No customers match that search.'
                    : 'No customers yet — connect an integration and run an import to get started.'
              }
              action={
                page > 1 ? (
                  <LinkButton href={pageHref(1)} variant="secondary" size="sm">
                    Back to first page
                  </LinkButton>
                ) : (
                  !search && (
                    <LinkButton href={`/workspace/${params.workspaceId}/integrations`} variant="secondary" size="sm">
                      Go to integrations
                    </LinkButton>
                  )
                )
              }
            />
          ) : (
            <Table>
              <TableHead>
                <tr>
                  <Th className="px-4 py-2 font-medium">
                    Customer
                  </Th>
                  <Th className="hidden px-4 py-2 font-medium lg:table-cell">
                    Email
                  </Th>
                  {/* `relative` keeps the absolutely positioned sr-only label inside the card instead of widening the page. */}
                  <Th className="relative w-10 px-4 py-2">
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </TableHead>
              <TableBody>
                {result.customers.map((customer) => {
                  const href = `/workspace/${params.workspaceId}/customers/${customer.canonicalCustomerId}`;
                  return (
                    <tr key={customer.canonicalCustomerId} className="group relative transition-colors hover:bg-accent-soft/50">
                      <td className="px-4 py-2 max-md:py-3">
                        <Link href={href} className="flex items-center gap-3 font-medium text-foreground after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-focus">
                          <Avatar name={customerName(customer)} size="sm" />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {customerName(customer)}
                            {/* Below lg the Email column is hidden, so the address sits under the name. */}
                            {customer.email && customer.email !== customerName(customer) && (
                              <span className="block text-xs font-normal text-muted-foreground lg:hidden">{customer.email}</span>
                            )}
                          </span>
                        </Link>
                      </td>
                      <td className="hidden px-4 py-2 text-muted-foreground [overflow-wrap:anywhere] lg:table-cell">{customer.email}</td>
                      <td className="px-4 py-2 text-right max-md:py-3">
                        <ChevronRightIcon className="ml-auto h-4 w-4 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                      </td>
                    </tr>
                  );
                })}
              </TableBody>
            </Table>
          )}

          {(page > 1 || result.hasMore) && (
            <div className="flex items-center justify-between border-t border-border bg-subtle/40 px-4 py-2">
              <span className="text-xs tabular-nums text-muted-foreground">Page {page}</span>
              <div className="flex items-center gap-2">
                <LinkButton
                  href={pageHref(page - 1)}
                  variant="secondary"
                  size="sm"
                  aria-disabled={page <= 1}
                  className={page <= 1 ? 'pointer-events-none opacity-50' : undefined}
                >
                  &larr; Previous
                </LinkButton>
                <LinkButton
                  href={pageHref(page + 1)}
                  variant="secondary"
                  size="sm"
                  aria-disabled={!result.hasMore}
                  className={!result.hasMore ? 'pointer-events-none opacity-50' : undefined}
                >
                  Next &rarr;
                </LinkButton>
              </div>
            </div>
          )}
        </div>
      </PageBody>
    </main>
  );
}
