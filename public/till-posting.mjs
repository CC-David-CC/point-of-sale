const assetTypes = ['bank','otherCurrentAsset'];
const liabilityTypes = ['otherCurrentLiability'];
const accountFields = [
  ['cash','Cash account',assetTypes],
  ['sales','Sales income',['income','otherIncome']],
  ['card','Card clearing account',assetTypes],
  ['other','Other tender account',assetTypes],
  ['credit','Store credit liability',liabilityTypes],
  ['tax','Sales tax liability',liabilityTypes],
  ['tips','Tips payable',liabilityTypes],
];

function element(tag,text) {
  const node=document.createElement(tag);
  if (text!==undefined) node.textContent=text;
  return node;
}

function label(text,input) {
  const row=element('label',text+' ');
  row.append(input);
  return row;
}

function button(text,action) {
  const control=element('button',text);
  control.type='button';
  control.onclick=action;
  return control;
}

export function installTillPosting(view,host,context,signal) {
  const request=(operation,fields={})=>context.files.request(operation,{resource:'point-of-sale',...fields});
  const launch=button('Till posting',open);
  view.element.querySelector('.binary-studio-tools').append(launch);

  async function acceptedFile(path) {
    const [file,head]=await Promise.all([context.files.read(path,{signal}),context.files.version(path,{signal})]);
    if (file.sha256!==head.sha256 || !head.acceptedRevision) throw Error('Reopen the latest accepted project.');
    return {path,revision:head.acceptedRevision,doc:JSON.parse(new TextDecoder().decode(file.data))};
  }

  function open() {
    if (view.element.querySelector('.pos-till-posting')) return;
    const dialog=element('dialog');
    dialog.className='pos-till-posting';
    dialog.setAttribute('aria-label','Till posting');
    dialog.style.cssText='max-width:90vw;max-height:85dvh;overflow:auto';
    const business=element('select'),books=element('select'),confirmed=element('input');
    const status=element('p'),receipts=element('ul'),destinationName=element('p'),stock=element('details');
    confirmed.type='checkbox';
    status.setAttribute('role','status');
    const accounts=new Map(accountFields.map(([key])=>[key,element('select')]));
    const products=new Map();
    let source=null,destination=null,ledgers=[],busy=false;

    const choose=button('Choose Accounting file',()=>run(async()=>{
      const path=await host.storage.pickWorkspaceFile({extensions:['.accountingbook'],signal});
      if (!path || !dialog.open) return;
      destination=await acceptedFile(String(path).replace(/^\//,''));
      const doc=destination.doc;
      ledgers=[{id:doc.location?.id??'@primary',name:doc.location?.name??'Primary book',doc},
        ...(doc.books??[]).map(b=>({id:b.profile.id,name:b.profile.name,doc:b.document}))];
      const currency=source.doc.shop.currency;
      ledgers=ledgers.filter(book=>(book.doc.backup.settings.currency||'USD')===currency);
      books.replaceChildren(...ledgers.map(book=>new Option(book.name+' · '+currency,book.id)));
      destinationName.textContent=destination.path;
      fillAccounts();
      if (!ledgers.length) throw Error('The Accounting file has no book in '+currency+'.');
    }));
    const connect=button('Connect till',()=>run(async()=>{
      const current=view.inspect();
      if (current.dirty || current.path!==source.path || current.acceptedRevision!==source.revision) {
        throw Error('Save the register and reopen Till posting.');
      }
      await request('till-connect',{business:business.value,path:source.path,revision:source.revision,
        destination:destination.path,destinationRevision:destination.revision,destinationBook:books.value,
        accounts:Object.fromEntries([...accounts].filter(([,field])=>field.value).map(([key,field])=>[key,field.value])),
        products:Object.fromEntries([...products].filter(([,field])=>field.value.trim()).map(([key,field])=>[key,field.value.trim()]))});
      await refresh();
    }));
    const refreshButton=button('Refresh posting receipts',()=>run(refresh));
    const close=button('Close',()=>dialog.close());
    const controls=element('p');
    controls.append(connect,' ',refreshButton,' ',close);
    stock.append(element('summary','Inventory SKU mapping'));
    dialog.append(element('h2','Till posting'),label('Business',business),destinationName,choose,
      label('Destination book',books));
    for (const [key,text] of accountFields) {
      const row=element('p');
      row.append(label(text,accounts.get(key)));
      dialog.append(row);
    }
    dialog.append(stock,label('Use existing receipts as opening history',confirmed),status,receipts,controls);

    function fillAccounts() {
      const chart=ledgers.find(book=>book.id===books.value)?.doc.backup.collections.accounts??[];
      for (const [key,,types] of accountFields) accounts.get(key).replaceChildren(new Option('Choose account',''),
        ...chart.filter(row=>row.active!==false&&types.includes(row.type)).map(row=>new Option(row.name||row.id,row.id)));
      confirmed.checked=false;
    }
    function update() {
      const unavailable=busy||!source||!business.value;
      business.disabled=busy||!source;
      choose.disabled=refreshButton.disabled=unavailable;
      books.disabled=unavailable||!books.value;
      connect.disabled=books.disabled||!accounts.get('cash').value||!accounts.get('sales').value||!confirmed.checked;
      for (const field of accounts.values()) field.disabled=books.disabled;
      for (const field of products.values()) field.disabled=unavailable;
    }
    async function refresh() {
      const {status:posting}=await request('till-status',{business:business.value,path:source.path});
      const decisions=posting?.decisions??[];
      const posted=decisions.filter(r=>r.accountingRevision).length;
      const queued=decisions.filter(r=>r.journal&&!r.accountingRevision).length;
      status.textContent=posting ? `${posted} Accounting journals posted · ${queued} pending` : 'No posting route for this till.';
      const phases={sale:'Sale',refund:'Refund',void:'Void'};
      receipts.replaceChildren(...decisions.map(r=>element('li',
        [r.day,`${phases[r.phase]} #${r.number}`,r.accountingRevision??r.issue??(r.journal?'Accounting pending':'No money movement'),r.stockEvent?'Stock queued':null]
          .filter(Boolean).join(' · '))));
    }
    async function run(action) {
      if (busy || !dialog.open || signal.aborted) return;
      busy=true;
      update();
      try { await action(); }
      catch (error) { if (dialog.open && !signal.aborted) status.textContent=error.message; }
      finally { busy=false;update(); }
    }
    business.onchange=()=>{confirmed.checked=false;void run(refresh);};
    books.onchange=()=>{fillAccounts();update();};
    confirmed.onchange=update;
    for (const field of accounts.values()) field.onchange=update;
    const stop=()=>dialog.close();
    dialog.onclose=()=>{
      signal.removeEventListener('abort',stop);
      dialog.remove();
      if (!signal.aborted) launch.focus();
    };
    signal.addEventListener('abort',stop,{once:true});
    view.element.append(dialog);
    dialog.showModal();
    void run(async()=>{
      const current=view.inspect();
      if (current.dirty || !current.path || !current.acceptedRevision) throw Error('Save the register first.');
      const {businesses}=await request('team-list');
      business.append(...businesses.filter(row=>row.role==='manager').map(row=>new Option(row.name,row.id)));
      if (!business.value) throw Error('A business manager can connect a till.');
      source=await acceptedFile(current.path);
      if (source.revision!==current.acceptedRevision) throw Error('Reopen the latest register.');
      if (!source.doc.shop || source.doc.shops?.length) throw Error('Name a single till for this project.');
      for (const product of source.doc.backup.products) {
        const field=element('input');
        field.maxLength=128;
        products.set(product.id,field);
        const row=element('p');
        row.append(label('Inventory SKU for '+product.name,field));
        stock.append(row);
      }
      await refresh();
    });
  }
}
