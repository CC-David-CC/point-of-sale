import { csvBlob, toCsv } from '../lib/csv.js';
import { shiftDate } from '../lib/dates.js';
import { CURRENCIES, formatMoney } from '../lib/money.js';
import { el } from './dom.js';
import { downloadBlob } from './download.js';
import { openModal } from './modal.js';
import { toast } from './toast.js';

export function shopTools(shops, active, { switchShop, saveShop, report }) {
  const original = String(shops.indexOf(active));
  const { shop } = active.project;
  const picker = el('select.select', { 'aria-label': 'Point of Sale shop' },
    shops.map((store, index) => el('option', { value: String(index) }, store.project.shop?.name ?? 'Default register')));
  picker.value = original;
  picker.addEventListener('change', async () => {
    const next = shops[Number(picker.value)];
    picker.value = original;
    if (!next || next === active) return;
    picker.disabled = true;
    try { await switchShop(next); }
    catch (error) { toast(error.message, { icon: 'alert' }); }
    finally { picker.disabled = false; }
  });
  const edit = (store) => editShop(store, active.settings.currency, saveShop);
  return el('div.shop-tools', { 'aria-label': 'Shop project' },
    picker,
    shop && el('span.small.muted', {}, `${shop.zone} · ${shop.currency}`),
    el('button.btn.btn-ghost', { type: 'button', onclick: () => edit(active) }, shop ? 'Rename shop' : 'Name shop'),
    shop && el('button.btn.btn-ghost', { type: 'button', onclick: () => edit(null) }, 'Add shop'),
    shops.length > 1 && el('button.btn.btn-ghost', { type: 'button', onclick: () => {
      const now = Date.now();
      const latest = shops.map((store) => store.today(now)).sort().at(-1);
      shopReport(latest, report);
    } }, 'Shop report'));
}

const field = (name, control) => el('label.field', {}, el('span.label', {}, name), control);

function editShop(existing, defaultCurrency, saveShop) {
  const profile = existing?.project.shop;
  const name = el('input.input', { name: 'shop-name', maxLength: 80, required: true,
    value: profile?.name ?? existing?.settings.storeName ?? '' });
  const zone = el('input.input', { name: 'shop-zone', readOnly: Boolean(profile), required: true,
    value: profile?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone });
  const currency = el('select.select', { name: 'shop-currency' },
    CURRENCIES.map(({ code }) => el('option', { value: code }, code)));
  currency.value = defaultCurrency;
  const warning = el('p.small', { role: 'alert', hidden: true });
  const button = el('button.btn.btn-primary', { type: 'submit' }, 'Save shop');
  const form = el('form.shop-form', {},
    field('Shop name', name), field('Time zone', zone),
    existing ? el('p.small.muted', {}, `Register currency: ${defaultCurrency}`) : field('Currency', currency),
    !profile && el('p.small.muted', {}, 'The calendar and currency stay fixed after setup.'),
    warning, button);
  const modal = openModal({ title: profile ? 'Rename shop' : existing ? 'Name the default shop' : 'Add shop', content: form });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
      await saveShop(existing, { name: name.value, zone: zone.value, currency: currency.value });
      modal.close();
    } catch (error) {
      warning.textContent = error.message;
      warning.hidden = false;
      button.disabled = false;
    }
  });
}

function shopReport(today, report) {
  const from = el('input.input', { type: 'date', value: shiftDate(today, -29), 'aria-label': 'From' });
  const to = el('input.input', { type: 'date', value: today, 'aria-label': 'Through' });
  const viewport = el('div.shop-report-scroll', { tabindex: 0, 'aria-label': 'Shop totals' });
  const download = el('button.btn.btn-primary', { type: 'button', disabled: true }, 'Download shop CSV');
  const headings = ['Shop', 'Time zone', 'Local date', 'Currency', 'Sales', 'Returns', 'Cash taken', 'Cash refunded', 'Net cash', 'Net sales'];
  const values = (row, money) => [row.name, row.zone, row.today, row.currency, row.sold, row.returns,
    ...[row.cashSales, row.cashRefunds, row.netCash, row.revenue].map((amount) => money(amount, row.currency))];
  let generation = 0;
  let rows = [];

  async function render() {
    const latest = ++generation;
    download.disabled = true;
    const range = { from: from.value, to: to.value };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(range.from) || !/^\d{4}-\d{2}-\d{2}$/.test(range.to) || range.to < range.from) {
      viewport.textContent = 'Choose an ordered date range.';
      return;
    }
    viewport.textContent = 'Reading registers…';
    try {
      const result = await report(range);
      if (latest !== generation) return;
      rows = result;
      viewport.replaceChildren(el('table', {},
        el('thead', {}, el('tr', {}, headings.map((label) => el('th', { scope: 'col' }, label)))),
        el('tbody', {}, rows.map((row) => {
          const [name, ...cells] = values(row, formatMoney);
          return el('tr', {}, el('th', { scope: 'row' }, name), cells.map((cell) => el('td', {}, cell)));
        }))));
      download.disabled = false;
    } catch (error) {
      if (latest === generation) viewport.textContent = error.message;
    }
  }

  from.addEventListener('change', render);
  to.addEventListener('change', render);
  download.addEventListener('click', () => {
    const csv = toCsv([['From', 'Through', ...headings],
      ...rows.map((row) => [from.value, to.value, ...values(row, (amount) => amount.toFixed(2))])]);
    downloadBlob(csvBlob(csv), `point-of-sale-shops-${from.value}_${to.value}.csv`);
  });
  openModal({ title: 'Shop report', wide: true, content: el('div.shop-form', {},
    el('p.small.muted', {}, 'Dates apply in each shop’s calendar. Amounts stay in their original currencies.'),
    el('div.shop-tools', {}, field('From', from), field('Through', to)), viewport, download) });
  render();
}
