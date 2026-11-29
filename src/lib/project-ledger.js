import { CURRENCIES } from './money.js';
import { todayISO } from './dates.js';
import { isRefund } from './refunds.js';
import { round2 } from './util.js';

const currencies = new Set(CURRENCIES.map(({ code }) => code));
const damaged = (message) => { throw new Error(`Invalid register ledger. ${message}`); };

function dateInMonth(date, month) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.slice(0, 7) !== month) return false;
  const utc = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(+utc) && utc.toISOString().slice(0, 10) === date;
}

export function validateProjectLedger(backup, currency) {
  const receipts = new Map();
  const numbers = new Set();
  if (currency && backup.settings.currency !== currency) damaged('The backup uses another shop currency.');

  for (const [month, sales] of Object.entries(backup.sales ?? {})) {
    for (const sale of sales) {
      const refund = isRefund(sale);
      if (typeof sale?.id !== 'string' || !sale.id || receipts.has(sale.id)
        || !Number.isSafeInteger(sale.number) || sale.number < 1 || numbers.has(sale.number)
        || !dateInMonth(sale.date, month) || !Number.isFinite(sale.at) || !Number.isFinite(sale.total)
        || (refund ? sale.total > 0 : sale.total < 0) || !Array.isArray(sale.lines) || !sale.lines.length
        || sale.lines.some((line) => typeof line?.name !== 'string' || !Number.isFinite(line.qty)
          || (refund ? line.qty >= 0 : line.qty <= 0))) damaged('A receipt has an invalid number, date or line.');
      if (sale.currency && !currencies.has(sale.currency)) damaged('A receipt has an unsupported currency.');
      if (currency && sale.currency && sale.currency !== currency) damaged('The register has receipts in another currency.');
      if (sale.timeZone !== undefined) {
        let date;
        try { date = typeof sale.timeZone === 'string' && sale.timeZone && todayISO(new Date(sale.at), sale.timeZone); }
        catch { damaged('A receipt has an invalid time zone.'); }
        if (date !== sale.date) damaged('A receipt date does not match its time zone.');
      }
      receipts.set(sale.id, sale);
      numbers.add(sale.number);
    }
  }

  const returned = new Map();
  const linked = new Set();
  for (const sale of receipts.values()) {
    if (isRefund(sale)) continue;
    if (sale.refunds != null && !Array.isArray(sale.refunds)) damaged('Invalid refund list on the original receipt.');
    for (const link of sale.refunds ?? []) {
      const refund = receipts.get(link?.id);
      if (!isRefund(refund) || linked.has(refund.id) || refund.refundOf !== sale.id || sale.voidedAt
        || refund.refundOfNumber !== sale.number || refund.refundOfDate !== sale.date
        || link.number !== refund.number || link.date !== refund.date || link.total !== refund.total
        || (refund.currency ?? backup.settings.currency) !== (sale.currency ?? backup.settings.currency)) {
        damaged('A refund does not match its original receipt.');
      }
      linked.add(refund.id);
      const indices = new Set();
      const amounts = returned.get(sale.id) ?? new Map();
      for (const line of refund.lines) {
        const index = line.refundOfLine;
        const original = sale.lines[index];
        if (!Number.isInteger(index) || !original || indices.has(index) || line.productId !== original.productId
          || line.name !== original.name || line.unit !== original.unit) damaged('A refund names an invalid receipt line.');
        indices.add(index);
        amounts.set(index, (amounts.get(index) ?? 0) - line.qty);
      }
      returned.set(sale.id, amounts);
    }
    for (const [index, line] of sale.lines.entries()) {
      const quantity = returned.get(sale.id)?.get(index) ?? 0;
      const recorded = line.refundedQty ?? 0;
      if (!Number.isFinite(recorded) || quantity > line.qty + 1e-9 || Math.abs(quantity - recorded) > 1e-9) {
        damaged('Returned quantities do not match the refund receipts.');
      }
    }
    const total = round2((sale.refunds ?? []).reduce((sum, refund) => sum - refund.total, 0));
    if (total > sale.total) damaged('Refunds exceed the original receipt total.');
  }
  for (const receipt of receipts.values()) {
    if (isRefund(receipt) && !linked.has(receipt.id)) damaged('A refund has no matching original receipt.');
  }

  if (currency) {
    const days = Object.values(backup.drawers ?? {}).flat();
    if (days.some(({ close }) => close?.currency && close.currency !== currency)
      || backup.credit?.some((entry) => entry.currency && entry.currency !== currency)) {
      damaged('Drawer or credit records use another currency.');
    }
  }
}
