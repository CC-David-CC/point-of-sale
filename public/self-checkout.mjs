function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, action) {
  const node = element('button', text);
  node.type = 'button';
  node.onclick = action;
  return node;
}

export function installSelfCheckout(view, context, signal) {
  view.element.querySelector('.binary-studio-tools').append(button('Self-checkout', open),
    button('Shelf availability', openShelf));

  async function openShelf() {
    if (view.element.querySelector('dialog[open]') || signal.aborted) return;
    const {project} = view.inspect();
    const dialog = element('dialog');
    dialog.setAttribute('aria-label', 'Shelf availability');
    const status = element('p', 'Loading shelf availability…');
    status.setAttribute('role', 'status');
    const close = () => dialog.close();
    dialog.append(element('h2', 'Shelf availability'), status, button('Close', close));
    view.element.append(dialog);
    signal.addEventListener('abort', close, {once: true});
    dialog.addEventListener('close', () => {
      signal.removeEventListener('abort', close);
      dialog.remove();
    }, {once: true});
    dialog.showModal();
    if (!project) {
      status.textContent = 'Open a saved register connected to Inventory.';
      return;
    }
    try {
      const shelf = await context.files.request('shelf-availability', {resource: 'point-of-sale', project});
      status.textContent = shelf.connected ? shelf.location : 'Connect this register to an Inventory shelf.';
      if (shelf.connected) {
        const rows = element('ul');
        for (const product of shelf.products) {
          rows.append(element('li', product.name + ' · ' + product.available + ' available'));
        }
        dialog.insertBefore(rows, dialog.lastElementChild);
      }
    } catch (error) {
      status.textContent = error.message;
    }
  }

  function open() {
    if (view.element.querySelector('.pos-self-checkout')) return;
    const {project, dirty} = view.inspect();
    const dialog = element('dialog');
    dialog.className = 'pos-self-checkout';
    dialog.setAttribute('aria-label', 'Self-checkout');
    dialog.style.cssText = 'width: min(32rem, 90vw); max-height: 85dvh; overflow: auto';
    const body = element('section');
    const status = element('p');
    status.setAttribute('role', 'status');
    const close = button('Close', () => dialog.close());
    dialog.append(element('h2', 'Self-checkout'), body, status, close);
    view.element.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    if (signal.aborted) {
      dialog.remove();
      return;
    }
    dialog.showModal();

    let lane, active, completed, quote;
    let busy = false;
    const basket = new Map();
    const request = (operation, data = {}) => context.files.request('self-checkout-' + operation,
      {resource: 'point-of-sale', project, ...data});
    const money = value => new Intl.NumberFormat(undefined, {
      style: 'currency', currency: lane.currency,
    }).format(value);

    async function run(task) {
      if (busy) return;
      busy = true;
      body.inert = true;
      close.disabled = true;
      status.textContent = 'Working…';
      try {
        await task();
      } catch (error) {
        status.textContent = active
          ? 'The result could not be confirmed. Recover this same checkout.'
          : error.message || 'Self-checkout is temporarily unavailable.';
      } finally {
        if (dialog.open) draw();
        busy = false;
        body.inert = false;
        close.disabled = false;
      }
    }

    async function updateQuote() {
      quote = null;
      if (!basket.size || active || (lane.removal && !lane.removal.approved)) return;
      quote = await request('quote', {items: Object.fromEntries(basket)});
      status.textContent = quote.issue || '';
    }

    async function load(operation, payload) {
      const panel = await request(operation, payload);
      status.textContent = panel.issue || '';
      if (panel.issue && lane) return;
      lane = panel;
      if (lane.enabled) {
        const pending = lane.attempts.find(attempt => attempt.state === 'pending');
        if (pending) active = {id: pending.id};
        if (lane.removal) {
          basket.clear();
          const items = lane.removal.approved ? lane.removal.remaining : lane.removal.items;
          for (const [id, qty] of Object.entries(items)) basket.set(id, qty);
        }
        await updateQuote();
      }
    }

    async function takePayment(operation, payload) {
      const result = await request(operation, payload);
      if (result.state === 'captured') {
        active = null;
        basket.clear();
        completed = result;
        await load('status');
        status.textContent = 'Payment captured and sale signed.';
      } else if (result.state === 'declined') {
        active = null;
        status.textContent = 'Payment declined. Your basket is ready for another card.';
      } else {
        if (result.state !== 'pending') active = null;
        if (!active) quote = null;
        status.textContent = result.issue || 'Recover this same checkout.';
      }
    }

    function start(token) {
      const id = crypto.randomUUID();
      const items = Object.fromEntries(basket);
      const cents = quote.cents;
      active = {id, items, token, cents};
      return takePayment('pay', {checkout: id, items, token, cents});
    }

    function drawAttendant() {
      const controls = element('section');
      controls.append(element('h3', 'Attendant'));
      const presets = element('select');
      presets.setAttribute('aria-label', 'Saved lane promotion');
      const empty = element('option', 'No promotion');
      empty.value = '';
      presets.append(empty);
      for (const promotion of lane.promotions) {
        const option = element('option', promotion.name);
        option.value = promotion.id;
        presets.append(option);
      }
      presets.value = lane.promotion?.id || '';
      controls.append(presets, button('Set lane promotion', () =>
        run(() => load('promotion', {product: presets.value || null}))),
        button('Check for removal requests', () => run(() => load('status'))));
      for (const removal of lane.removalRequests) {
        const product = lane.products.find(row => row.id === removal.product);
        const row = element('p', 'Remove one ' + (product?.name || removal.product) + ' ');
        row.append(button('Approve removal', () => run(() => load('approve-removal', {removal: removal.id}))));
        controls.append(row);
      }
      body.append(controls);
    }

    function draw() {
      body.replaceChildren();
      if (!lane || lane.issue) return;
      if (!lane.connected) {
        body.append(element('p', 'Open a saved register connected to Accounting and Inventory.'));
        return;
      }
      if (!lane.enabled) {
        body.append(element('p', 'This register is set up for staffed sales.'));
        if (lane.canEnable) body.append(button('Enable test self-checkout', () => run(() => load('enable'))));
        return;
      }
      body.append(element('p', 'Test cards only'));
      if (completed) {
        body.append(element('h3', 'Receipt #' + completed.number),
          element('p', money(completed.cents / 100) + ' captured'),
          element('p', 'Payment reference ' + completed.reference),
          button('Start another checkout', () => {
            completed = null;
            status.textContent = '';
            draw();
          }));
        return;
      }
      if (active) {
        const {id, items, token, cents} = active;
        body.append(element('p', 'Checkout ' + id),
          button('Recover checkout', () => run(() => items
            ? takePayment('pay', {checkout: id, items, token, cents})
            : takePayment('recover', {checkout: id}))));
        return;
      }
      if (lane.canEnable) drawAttendant();
      if (lane.promotion) body.append(element('p', 'Promotion: ' + lane.promotion.name));
      const scan = element('input');
      scan.type = 'search';
      scan.autocomplete = 'off';
      scan.setAttribute('aria-label', 'Item barcode');
      const form = element('form');
      const add = element('button', 'Add item');
      add.type = 'submit';
      form.append(scan, add);
      form.onsubmit = event => {
        event.preventDefault();
        const item = lane.products.find(product => product.sku === scan.value.trim());
        if (!item || (basket.get(item.id) || 0) >= 999) {
          status.textContent = 'That barcode or quantity is unavailable.';
          return;
        }
        basket.set(item.id, (basket.get(item.id) || 0) + 1);
        void run(updateQuote).then(() => body.querySelector('input')?.focus());
      };
      if (!lane.removal) body.append(form);
      if (basket.size) {
        const lines = element('ul');
        for (const product of lane.products) {
          const quantity = basket.get(product.id);
          if (!quantity) continue;
          const row = element('li', quantity + ' × ' + product.name + ' · ' + money(product.price));
          if (!lane.removal && !lane.canEnable) {
            row.append(button('Request removal', () => run(() => load('request-removal', {
              removal: crypto.randomUUID(), product: product.id, items: Object.fromEntries(basket),
            }))));
          }
          lines.append(row);
        }
        body.append(lines);
        if (quote?.cents) {
          body.append(element('p', 'Total ' + money(quote.cents / 100)),
            button('Pay with approved test card', () => run(() => start('tok_test_approve'))),
            button('Pay with declined test card', () => run(() => start('tok_test_decline'))));
        } else if (!lane.removal || lane.removal.approved) {
          body.append(button('Refresh total', () => run(() => load('status'))));
        }
      }
      if (lane.removal) {
        body.append(element('p', lane.removal.approved ? 'Removal approved.' : 'Waiting for attendant approval.'));
        if (!lane.removal.approved) body.append(button('Check removal approval', () => run(() => load('status'))));
        body.append(button('Cancel checkout', () => run(async () => {
          await load('cancel-removal', {removal: lane.removal.id});
          if (!lane.removal) {
            basket.clear();
            quote = null;
            status.textContent = '';
          }
        })));
      }
      const prior = lane.attempts.filter(attempt => attempt.state === 'captured');
      if (prior.length) {
        const history = element('ul');
        for (const attempt of prior) {
          const row = element('li');
          row.append(button('Recover receipt #' + attempt.number,
            () => run(() => takePayment('recover', {checkout: attempt.id}))));
          history.append(row);
        }
        body.append(history);
      }
    }

    if (!project || dirty) {
      status.textContent = 'Open a saved register and save any edits before starting self-checkout.';
      return;
    }
    void run(() => load('status'));
  }
}
