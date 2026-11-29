import { daySummary } from './drawer.js';
import { CURRENCIES } from './money.js';
import { round2, uid } from './util.js';

export function shopProfile({ name, zone, currency }, id = uid()) {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
    throw new Error('Enter a shop name of up to 80 characters.');
  }
  if (typeof zone !== 'string' || !/^(?:UTC|[a-z_]+(?:\/[a-z0-9_+.-]+)+)$/i.test(zone)) {
    throw new Error('Enter an IANA time zone such as America/Los_Angeles or Asia/Tokyo.');
  }
  try { zone = new Intl.DateTimeFormat(undefined, { timeZone: zone }).resolvedOptions().timeZone; }
  catch { throw new Error('That time zone is not recognized.'); }
  if (!CURRENCIES.some(({ code }) => code === currency)) throw new Error('Choose a supported shop currency.');
  return { id, name: name.trim(), zone, currency };
}

export function projectShops(doc) {
  if (!doc) return [{ profile: null, document: null }];
  const nested = doc.shops === undefined ? [] : doc.shops;
  if (!Array.isArray(nested) || (nested.length && !doc.shop)) throw new Error('Invalid Point of Sale shop list.');
  const ids = new Set();
  const names = new Set();
  function readShop(profile) {
    if (!profile || typeof profile.id !== 'string' || ids.has(profile.id)) throw new Error('A shop identifier is missing or duplicated.');
    const shop = shopProfile(profile, profile.id);
    const key = shop.name.toLowerCase();
    if (names.has(key)) throw new Error('A shop name is duplicated.');
    ids.add(shop.id);
    names.add(key);
    return shop;
  }
  return [
    { profile: doc.shop === undefined ? null : readShop(doc.shop), document: doc },
    ...nested.map((entry) => {
      const profile = readShop(entry?.shop);
      if (!entry.document || entry.document.shops !== undefined || entry.document.shop !== undefined) {
        throw new Error('Invalid nested Point of Sale shop.');
      }
      return { profile, document: entry.document };
    }),
  ];
}

export async function summarizeShop(store, { from, to }, now) {
  const sales = await store.salesInRange(from, to);
  const totals = daySummary({ date: to, sales });
  return {
    ...store.project.shop,
    today: store.today(now),
    sold: totals.salesCount,
    returns: totals.refundCount,
    cashSales: totals.cashSales,
    cashRefunds: totals.cashRefunds,
    netCash: round2(totals.cashSales - totals.cashRefunds),
    revenue: totals.revenue,
  };
}
