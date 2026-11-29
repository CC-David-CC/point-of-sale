# Point of Sale on WebOS

The source is src/pos in HeyPuter/everything at 4942b165249ac1bec4109063cee242824877309e. The root MIT license, original package lock and third-party notices accompany the checkout. Run npm ci, npm test -- --maxWorkers=2 --testTimeout=30000 and npm run build.

The .posregister file contains the versioned Point of Sale backup, its catalog and tender records, monthly receipt files, open carts and local product photos. The hosted store has a fresh in-memory catalog and file store for each open document. It checks the upstream backup against the receipt ledger before replacing an open register. webos/index.mjs uses the Desktop mount contract, and webos/editor.js uses the existing viewer's mountJsonProject and projectAttachments helpers for accepted revisions and binary file handling. The cashier can record manual cash or other offline tenders, inspect the receipt and download a receipt image. Payment processors, external delivery, shared tills and peripheral integration are separate candidates. Stock, expenses, cash and sales reporting overlap Inventory and Accounting.

## Physical phone replay

1. Open Office → Point of Sale and add a custom item to the register. Open the cart, charge the shown total, select Cash and complete the sale. Choose View to inspect the receipt. Use the receipt image download to obtain a local copy.
2. Save as Review.posregister, close and sign in again. Reopen from My files. Open Receipts and check the item, tender and total. Record another test sale, save and reopen to verify both receipt numbers.
3. Try Save as at a separate occupied name with an edit pending. Check both the edit and the existing file survive.
4. In Anon, record a separate test cash sale. Save and reopen the temporary register in the same tab. Check a fresh guest session has separate Files.
