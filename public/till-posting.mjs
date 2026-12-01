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

export function installTillPosting(view,host,context,signal,registers,accounting) {
  const request=(operation,fields={})=>context.files.request(operation,{resource:'point-of-sale',...fields});
  const launch=button('Till posting',open);
  view.element.querySelector('.binary-studio-tools').append(launch);

  async function acceptedFile(path) {
    const [file,head]=await Promise.all([context.files.read(path,{signal}),context.files.version(path,{signal})]);
    if (file.sha256!==head.sha256 || !head.acceptedRevision) throw Error('Reopen the latest accepted project.');
    return {path,project:null,title:path,revision:head.acceptedRevision,doc:JSON.parse(new TextDecoder().decode(file.data))};
  }

  async function acceptedProject(store,project,expected) {
    const opened=await store.open(context.files,project,expected);
    return {path:null,project,title:opened.title,revision:opened.acceptedRevision,
      doc:JSON.parse(new TextDecoder().decode(opened.data))};
  }

  function open() {
    if (view.element.querySelector('.pos-till-posting')) return;
    const dialog=element('dialog');
    dialog.className='pos-till-posting';
    dialog.setAttribute('aria-label','Till posting');
    dialog.style.cssText='max-width:90vw;max-height:85dvh;overflow:auto';
    const business=element('select'),books=element('select'),confirmed=element('input'),projects=element('select');
    const status=element('p'),receipts=element('ul'),destinationName=element('p'),stock=element('details');
    confirmed.type='checkbox';
    status.setAttribute('role','status');
    const accounts=new Map(accountFields.map(([key])=>[key,element('select')]));
    const products=new Map();
    let source=null,destination=null,ledgers=[],busy=false,nextProject=null;
    const projectRevisions=new Map();
    projects.append(new Option('Choose project',''));

    const choose=button('Choose Accounting file',()=>run(async()=>{
      const path=await host.storage.pickWorkspaceFile({extensions:['.accountingbook'],signal});
      if (!path || !dialog.open) return;
      const saved=await acceptedFile(String(path).replace(/^\//,''));
      projects.value='';
      setDestination(saved);
    }));
    const more=button('More Accounting projects',()=>run(()=>loadProjects(nextProject)));
    const connect=button('Connect till',()=>run(async()=>{
      const current=view.inspect();
      if (current.dirty || current.path!==source.path || (current.project ?? null)!==source.project ||
          current.acceptedRevision!==source.revision) {
        throw Error('Save the register and reopen Till posting.');
      }
      const target=destination.project ? {destinationProject:destination.project} : {destination:destination.path};
      await request('till-connect',{business:business.value,...sourceFields(),revision:source.revision,
        ...target,destinationRevision:destination.revision,destinationBook:books.value,
        accounts:Object.fromEntries([...accounts].filter(([,field])=>field.value).map(([key,field])=>[key,field.value])),
        products:Object.fromEntries([...products].filter(([,field])=>field.value.trim()).map(([key,field])=>[key,field.value.trim()]))});
      await refresh();
    }));
    const refreshButton=button('Refresh posting receipts',()=>run(refresh));
    const close=button('Close',()=>dialog.close());
    const controls=element('p');
    controls.append(connect,' ',refreshButton,' ',close);
    stock.append(element('summary','Inventory SKU mapping'));
    dialog.append(element('h2','Till posting'),label('Business',business),
      label('Saved Accounting project',projects),more,choose,destinationName,label('Destination book',books));
    for (const [key,text] of accountFields) {
      const row=element('p');
      row.append(label(text,accounts.get(key)));
      dialog.append(row);
    }
    dialog.append(stock,label('Use existing receipts as opening history',confirmed),status,receipts,controls);

    function sourceFields() {
      return source.project ? {project:source.project} : {path:source.path};
    }

    async function loadProjects(after) {
      const page=await accounting.list(context.files,after);
      for (const record of page.projects) {
        projectRevisions.set(record.id,record.acceptedRevision);
        projects.add(new Option(record.title,record.id));
      }
      nextProject=page.next;
    }

    function setDestination(saved) {
      destination=saved;
      const doc=saved?.doc;
      const currency=source.doc.shop.currency;
      ledgers=doc ? [{id:doc.location?.id??'@primary',name:doc.location?.name??'Primary book',doc},
        ...(doc.books??[]).map(b=>({id:b.profile.id,name:b.profile.name,doc:b.document}))]
        .filter(book=>(book.doc.backup.settings.currency||'USD')===currency) : [];
      books.replaceChildren(...ledgers.map(book=>new Option(book.name+' · '+currency,book.id)));
      destinationName.textContent=saved?.title ?? '';
      fillAccounts();
      if (doc && !ledgers.length) throw Error('The Accounting project has no book in '+currency+'.');
    }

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
      projects.disabled=unavailable||projectRevisions.size===0;
      more.hidden=!nextProject;
      more.disabled=unavailable;
      books.disabled=unavailable||!books.value;
      connect.disabled=books.disabled||!accounts.get('cash').value||!accounts.get('sales').value||!confirmed.checked;
      for (const field of accounts.values()) field.disabled=books.disabled;
      for (const field of products.values()) field.disabled=unavailable;
    }
    async function refresh() {
      const {status:posting}=await request('till-status',{business:business.value,...sourceFields()});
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
    projects.onchange=()=>void run(async()=>{
      setDestination(null);
      if (projects.value) {
        setDestination(await acceptedProject(accounting,projects.value,projectRevisions.get(projects.value)));
      }
    });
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
      if (current.dirty || (!current.path && !current.project) || !current.acceptedRevision) throw Error('Save the register first.');
      const {businesses}=await request('team-list');
      business.append(...businesses.filter(row=>row.role==='manager').map(row=>new Option(row.name,row.id)));
      if (!business.value) throw Error('A business manager can connect a till.');
      const opened=current.project ? await acceptedProject(registers,current.project,current.acceptedRevision) : await acceptedFile(current.path);
      if (opened.revision!==current.acceptedRevision) throw Error('Reopen the latest register.');
      if (!opened.doc.shop || opened.doc.shops?.length) throw Error('Save a single till in this project.');
      source=opened;
      for (const product of source.doc.backup.products) {
        const field=element('input');
        field.maxLength=128;
        products.set(product.id,field);
        const row=element('p');
        row.append(label('Inventory SKU for '+product.name,field));
        stock.append(row);
      }
      await refresh();
      try { await loadProjects(null); }
      catch (error) { if (![403,404].includes(error.status)) throw error; }
    });
  }
}
