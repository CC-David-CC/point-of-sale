import { describe, expect, it } from 'vitest';
import { restoreGeneratedRegister, sameRegisterBackup } from '../src/lib/project-storage.js';

describe('generated register exports', () => {
  const draft = { lines:[{ name:'Honey',qty:1 }] };
  const backup = {
    settings:{ currency:'USD',nextReceipt:1002 },
    products:[{ id:'honey',name:'Honey',photo:1 }],
    sales:{ '2027-02':[{ id:'sale',total:12.50 }], '2027-01':[] },
    drawers:{ '2027-02':[{ date:'2027-02-02' }] },
    stockMovements:{},
    stocktakes:{},
  };

  it('regenerates the temporary editor files and retains the original photo and draft', async () => {
    const photo = new Blob([new Uint8Array([255,216,255])],{type:'image/jpeg'});
    const files = new Map([['pos-data/product-images/honey.jpg',photo]]);
    const entries = [['pos:draft:v1',draft],['pos:settings:v1',{pin:{hash:'local'}}]];
    const records = restoreGeneratedRegister(backup,entries,files);
    expect(JSON.parse(records.get('pos:months:v1'))).toEqual(['2027-02','2027-01']);
    expect(JSON.parse(records.get('pos:settings:v1'))).toEqual({...backup.settings,pin:{hash:'local'}});
    expect(JSON.parse(records.get('pos:draft:v1'))).toEqual(draft);
    expect(JSON.parse(await files.get('pos-data/sales-2027-02.json').text())).toEqual(backup.sales['2027-02']);
    expect(JSON.parse(await files.get('pos-data/drawer-2027-02.json').text())).toEqual(backup.drawers['2027-02']);
    expect(files.get('pos-data/product-images/honey.jpg')).toBe(photo);
  });

  it('refuses conflicting history and settings overrides', () => {
    const path = 'pos-data/sales-2027-02.json';
    expect(() => restoreGeneratedRegister(backup,[],new Map([[path,new Blob(['[]'])]]))).toThrow(/duplicate/);
    expect(() => restoreGeneratedRegister(backup,[['pos:settings:v1',{currency:'JPY'}]],new Map())).toThrow(/settings/);
  });

  it('compares backup facts independently of JSON object key order and export time', () => {
    const original = { exportedAt:1,settings:{ currency:'USD',nextReceipt:1003 },sales:[{ id:'a' },{ id:'b' }] };
    const reordered = { sales:original.sales,settings:{ nextReceipt:1003,currency:'USD' },exportedAt:2 };
    expect(sameRegisterBackup(original,reordered)).toBe(true);
    expect(sameRegisterBackup(original,{...reordered,sales:[...reordered.sales].reverse()})).toBe(false);
  });

  it('reopens an appended server sale in display order while checking the signed line and payment', async () => {
    const old = { id:'first', at:1000, number:1001, total:5 };
    const newSale = { id:'second', at:1000, number:1002, total:4,
      cardCheckout:{ id:'second', reference:'captured' }, lines:[{ qty:1, discountAmount:1 }] };
    const expected = { sales:{ '2027-02':[old,newSale] } };
    const displayed = { sales:{ '2027-02':[newSale,old] } };
    const files = new Map();
    restoreGeneratedRegister(expected, [], files);
    expect(JSON.parse(await files.get('pos-data/sales-2027-02.json').text())).toEqual(displayed.sales['2027-02']);
    expect(sameRegisterBackup(displayed, expected)).toBe(true);
    expect(sameRegisterBackup({ sales:{ '2027-02':[{ ...newSale,total:5 },old] } }, expected)).toBe(false);
    expect(expected.sales['2027-02']).toEqual([old,newSale]);
  });
});
