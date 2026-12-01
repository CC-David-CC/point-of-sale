# Point of Sale on WebOS

The source is src/pos in HeyPuter/everything at 4942b165249ac1bec4109063cee242824877309e. The root MIT license, original package lock and third-party notices accompany the checkout. Run npm ci, npm test -- --maxWorkers=2 --testTimeout=30000 and npm run build.

The `.posregister` format carries a versioned catalog, numbered receipts and tenders, drawer and stock records, open carts and original product photos. The hosted editor has a fresh in-memory workspace for each open project. The Files import adapter validates the legacy backup against its embedded monthly files and catalog entries. The generated layout carries one copy of each archived collection. On open the editor rebuilds its transient month indexes and files. Manual restore points remain exportable. WebOS projects use the existing accepted revisions and do not generate automatic restore-point files.

`webos/index.mjs` uses the Desktop mount contract. `webos/editor.js` uses the viewer's `mountJsonProject` and `projectAttachments` helpers. The cashier can record manual cash or other offline tenders, inspect the receipt and download a receipt image. Payment processors, external delivery and peripherals remain separate service candidates. Stock, expenses, cash and sales reporting overlap Inventory and Accounting.

The PostgreSQL migrations register `.posregister` with WebOS Storage's generated project codec. One scoped field and array position determine a value in an accepted edition. An unchanged value remains effective into later editions. Price, tender and drawer amounts use exact integer hundredths. Attachments point to the existing content store and keep their earlier digest when a later edition replaces them. The Files runtime can use normal signed read and write commands. Direct access to the POS relations is restricted to the database owner.

## Physical phone replay

1. Open Office → Point of Sale and add a custom item to the register. Open the cart, charge the shown total, select Cash and complete the sale. Choose View to inspect the receipt. Use the receipt image download to obtain a local copy.
2. Save as Review.posregister, close and sign in again. Reopen from My files. Open Receipts and check the item, tender and total. Record another test sale, save and reopen to verify both receipt numbers.
3. Try Save as at a separate occupied name with an edit pending. Check both the edit and the existing file survive.
4. In Anon, record a separate test cash sale. Save and reopen the temporary register in the same tab. Check a fresh guest session has separate Files.
