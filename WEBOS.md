# Point of Sale on WebOS

## Add a catalog product

From an empty register, choose **Add products → Add your first product**. Enter a name, a SKU or barcode and a price. Choose **Add product**. If the price is invalid, correct it in the focused field. The product name stays in place.

Use the product search to find the SKU. Choose **Edit** to change the price, then **Save changes**. **Close** in the product sheet abandons unfinished edits immediately.

### Save and reopen

After applying the change in the app, choose **Save** in the top project toolbar. Give a new project a name. Wait for the saved status, then use **Open** and check the saved values. If WebOS cannot confirm a save, stay in the editor and retry.

This WebOS update warns before closing a project with changes in the tested form. If you see **Finish or cancel the open form**, return to the form and apply or cancel it first. Cancelling one edit leaves earlier unsaved changes in the project. Unsubmitted fields are kept in the open window only. A reload or browser crash can still lose them.

### Compatibility checked on December 13, 2026

The workflow above passed in isolated Chromium 141 sessions on Intel UHD Graphics 620 at widths of 390 and 1366 CSS pixels and on SwiftShader software rendering at 390, 820 and 1366. Each run used synthetic data and simulated project storage. It covered invalid input, cancellation, a failed save, retry, editing and reopening. The smaller layouts used browser touch emulation. Physical devices, assistive technology and live record edits remain unverified here.

The trial used a product with stock tracking off. Checkout, payment processing, inventory movement, receipt printing and cash drawer hardware remain unverified here.

No app-specific agent command was registered for this workflow at launch. An agent controlling the interface should use the same form and wait for the project save confirmation.

The source is src/pos in HeyPuter/everything at 4942b165249ac1bec4109063cee242824877309e. The root MIT license, original package lock and third-party notices accompany the checkout. Run npm ci, npm test -- --maxWorkers=2 --testTimeout=30000 and npm run build.

The `.posregister` format carries a versioned catalog, numbered receipts and tenders, drawer and stock records, open carts and original product photos. The hosted editor has a fresh in-memory workspace for each open project. The Files import adapter validates the legacy backup against its embedded monthly files and catalog entries. The generated layout carries one copy of each archived collection. On open the editor rebuilds its transient month indexes and files. Manual restore points remain exportable. WebOS projects use the existing accepted revisions and do not generate automatic restore-point files.

`webos/index.mjs` uses the Desktop mount contract. `webos/editor.js` uses the viewer's `mountJsonProject` and `projectAttachments` helpers. The cashier can record manual cash or other offline tenders, inspect the receipt and download a receipt image. Payment processors, external delivery and peripherals remain separate service candidates. Stock, expenses, cash and sales reporting overlap Inventory and Accounting.

The PostgreSQL migrations register `.posregister` with WebOS Storage's generated project codec. One scoped field and array position determine a value in an accepted edition. An unchanged value remains effective into later editions. Price, tender and drawer amounts use exact integer hundredths. Attachments point to the existing content store and keep their earlier digest when a later edition replaces them. The Files runtime can use normal signed read and write commands. Direct access to the POS relations is restricted to the database owner.

## Managed tills and posting receipts

Save one till per managed project. In **Till posting**, select a saved Accounting project and its book in the same currency. The **Choose Accounting file** control supports a named file in My files. Choose the cash and sales accounts, add any other tender, tax or tips accounts used by that till, and map stock products by SKU. Review the opening history choice before connecting. In **Team projects**, grant the operator edit access to that one project. The cashier takes a working copy, opens it directly in Point of Sale, records the sale offline if needed, saves it and submits the accepted change. Returns retain the original receipt number and the operator's restock decision. A signed full void requires the manager.

The business and portable or shop identity identify one origin. A route and receipt decision key identify one accepted decision. Its actor and source revision stand separately from its Accounting delivery receipt. A stock event has independent SKU quantities by event and a reference to the original movement when restocked or voided. Returned counts and links on the sale are regenerated from the return lines. The journal outbox and stock outbox commit with the accepted decision. The existing Accounting worker retries eligible journals during signed activity of the destination owner. Inventory consumes the separate stock outbox in its own integration. The posting dialog distinguishes queued stock from delivered journals.

For a CodiCoin sale, connect an Other tender account to the till and have the buyer pay the shop's organization wallet in Ledger. The buyer and cashier agree how much CC settles the displayed register total. In Payment, select **CodiCoin** and enter the received CC amount and Ledger reference. The register checks the credit to the shop's regular wallet. The fee is paid separately by the payer. Save the sale and, on a working copy, submit the accepted change before releasing the goods. The receipt displays the transfer principal and reference. The till posts the sale value to the Other tender account. A transfer can pay only one register sale and cannot also be applied in Invoicing. CodiCoin refunds need a separately confirmed outgoing payment and are currently unavailable in this register.

Retirement keeps the accepted editions of standalone receipts, recorded drawer activity, completed stock movements and submitted till decisions. It removes unsubmitted cashier edits and unreferenced draft photos. A retiring cashier's submitted edition and actor remain available to Inventory delivery. An active cashier can reopen their explicitly shared archived till as a read-only copy. A posting connection confers no read access.

## Physical phone replay

1. Open Management → Finance & Sales → Point of Sale and add a custom item to the register. Open the cart, charge the shown total, select Cash and complete the sale. Choose View to inspect the receipt. Use the receipt image download to obtain a local copy.
2. Save as Review.posregister, close and sign in again. Reopen from My files. Open Receipts and check the item, tender and total. Record another test sale, save and reopen to verify both receipt numbers.
3. Try Save as at a separate occupied name with an edit pending. Check both the edit and the existing file survive.
4. In Anon, record a separate test cash sale. Save and reopen the temporary register in the same tab. Check a fresh guest session has separate Files.
