# Point of Sale for WebOS

Build a product catalog, record a cash sale, and download or print the receipt. Open **Management → Finance & Sales → Point of Sale**. The register supports manual tender recording and can complete a cash sale while offline.

When signed in, use **Save** and **Open** in Point of Sale to keep and reopen registers under your WebOS account. **Download** produces an editable `.posregister` copy. **My files** can open a separate register file. Anon registers are temporary within the guest session.

Name your first shop in the register toolbar. Add shops with their own time zones and currencies, catalogs, drawers, and receipt histories. Use **Shop report** to compare recorded sales, refunds, and cash totals or download them as CSV. All shops save together in the editable project. Currency is fixed once you name the shop or record its first financial activity.

With Node 24.22.3, run `npm ci`, `npm test -- --maxWorkers=2`, and `npm run build`. The JavaScript editor mounts in the WebOS Desktop document host. [Integration and review notes](WEBOS.md)

[Original HeyPuter source revision](https://github.com/HeyPuter/everything/tree/4942b165249ac1bec4109063cee242824877309e/src/pos) · [MIT license](LICENSE) · [Third-party notices](public/legal)
