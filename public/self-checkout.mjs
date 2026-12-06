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
  view.element.querySelector('.binary-studio-tools').append(button('Self-checkout', open));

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

    let lane, active, completed;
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

    async function load(operation) {
      lane = await request(operation);
      status.textContent = lane.issue || '';
      if (lane.enabled) {
        const pending = lane.attempts.find(attempt => attempt.state === 'pending');
        if (pending) active = {id: pending.id};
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
        status.textContent = result.issue || 'Recover this same checkout.';
      }
    }

    function start(token) {
      const id = crypto.randomUUID();
      const items = Object.fromEntries(basket);
      active = {id, items, token};
      return takePayment('pay', {checkout: id, items, token});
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
        const {id, items, token} = active;
        body.append(element('p', 'Checkout ' + id),
          button('Recover checkout', () => run(() => items
            ? takePayment('pay', {checkout: id, items, token})
            : takePayment('recover', {checkout: id}))));
        return;
      }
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
        status.textContent = '';
        draw();
        body.querySelector('input').focus();
      };
      body.append(form);
      if (basket.size) {
        const lines = element('ul');
        for (const product of lane.products) {
          const quantity = basket.get(product.id);
          if (quantity) lines.append(element('li', quantity + ' × ' + product.name + ' · ' + money(product.price)));
        }
        body.append(lines, button('Pay with approved test card', () => run(() => start('tok_test_approve'))),
          button('Pay with declined test card', () => run(() => start('tok_test_decline'))));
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
