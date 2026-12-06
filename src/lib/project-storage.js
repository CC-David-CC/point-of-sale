const catalogKeys = ['settings','products','categories','taxes','discounts','customers','credit'];
const monthFiles = [
  ['sales','months','sales'],
  ['drawers','drawers','drawer'],
  ['stockMovements','stock-months','stock'],
  ['stocktakes','stocktake-months','stocktake'],
];

export function compareReceiptsByNewest(a, b) {
  return (b.at || 0) - (a.at || 0) || (b.number || 0) - (a.number || 0);
}

// Signed Files exports keep one copy of the business records. The existing
// editor still uses its own in-memory keys and monthly files while it is open.
export function restoreGeneratedRegister(backup, entries, files) {
  const records = new Map(entries.map(([key,value]) => [key, JSON.stringify(value)]));
  const settingsKey = 'pos:settings:v1';
  const settings = records.has(settingsKey) ? JSON.parse(records.get(settingsKey)) : {};
  if (!settings || typeof settings!=='object' || Object.keys(settings).some(key=>key!=='pin')) {
    throw Error('Invalid register settings.');
  }
  for (const key of catalogKeys) {
    const value = key === 'settings' ? {...backup.settings,...settings} : backup[key];
    if (value !== undefined) records.set(`pos:${key}:v1`, JSON.stringify(value));
  }
  for (const [collection,key,filename] of monthFiles) {
    const archive = backup[collection] ?? {};
    const months = Object.keys(archive).sort().reverse();
    records.set(`pos:${key}:v1`, JSON.stringify(months));
    for (const month of months) {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month)) throw Error('Invalid register month.');
      const path = `pos-data/${filename}-${month}.json`;
      if (files.has(path)) throw Error('Register history contains a duplicate attachment.');
      const value = archive[month];
      const rows = collection === 'sales' && Array.isArray(value) ? [...value].sort(compareReceiptsByNewest) : value;
      files.set(path,new Blob([JSON.stringify(rows)],{type:'application/json'}));
    }
  }
  return records;
}

function sameValue(actual, expected) {
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object'
      || Array.isArray(actual) !== Array.isArray(expected)) return false;
  const keys = Object.keys(actual);
  return keys.length === Object.keys(expected).length
    && keys.every(key => Object.hasOwn(expected,key) && sameValue(actual[key],expected[key]));
}

export function sameRegisterBackup(actual, expected) {
  const {exportedAt: actualTime, ...actualData} = actual;
  const {exportedAt: expectedTime, ...expectedData} = expected;
  const sales = expectedData.sales;
  if (sales && !Array.isArray(sales)) {
    // The editor presents monthly receipts newest first. Signed server
    // editions can append a sale to the prior archive in acceptance order.
    expectedData.sales = Object.fromEntries(Object.entries(sales).map(([month, receipts]) =>
      [month, Array.isArray(receipts) ? [...receipts].sort(compareReceiptsByNewest) : receipts]));
  }
  return sameValue(actualData, expectedData);
}
