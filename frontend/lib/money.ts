/**
 * BRAYN records order totals and opportunity estimates as the provider's raw numeric string; NO currency is stored
 * anywhere (see the schema notes on `commerce_orders.total_price` and `revenue_opportunities.estimated_revenue`), and
 * workspace/customer totals are plain sums of those raw values. So amounts are shown as grouped numbers with no
 * currency symbol, and a total must never be presented as one currency. Formatting is locale-independent on purpose:
 * `toLocaleString` can differ between the server and the browser and break hydration.
 */
export const DISPLAY_CURRENCY_SYMBOL = '₹';

/** Shown wherever totals are summed, so the symbol is never mistaken for a recorded currency. */
export const AMOUNT_UNIT_NOTE = `Amounts are shown in ${DISPLAY_CURRENCY_SYMBOL} for readability; the store's currency is not recorded, so totals are plain sums with no conversion.`;

/** An amount for display: the one display currency symbol before the grouped number; a missing value stays a bare dash. */
export function formatMoney(raw: string | null | undefined): string {
  const amount = formatAmount(raw);
  return amount === '—' || !/^-?\d/.test(amount) ? amount : amount.startsWith('-') ? `-${DISPLAY_CURRENCY_SYMBOL}${amount.slice(1)}` : `${DISPLAY_CURRENCY_SYMBOL}${amount}`;
}

/** "1234567.5" -> "1,234,567.50", "1200" -> "1,200", "28.00" stays "28.00"; anything that is not a plain decimal is returned untouched. */
export function formatAmount(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!match) return raw;
  const [, sign, whole, fraction] = match;
  const grouped = whole!.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  // Keep the stored precision (never round); only pad a lone decimal digit so 5.5 reads 5.50.
  const decimals =
    fraction === undefined ? '' : `.${fraction.length === 1 ? `${fraction}0` : fraction}`;
  return `${sign}${grouped}${decimals}`;
}
