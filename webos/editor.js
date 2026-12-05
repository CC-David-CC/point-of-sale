import '../src/styles/index.css';
import {Store,useStore} from '../src/lib/store.js';
import {summarizeBackup} from '../src/lib/backup.js';
import {validateProjectLedger} from '../src/lib/project-ledger.js';
import {restoreGeneratedRegister,sameRegisterBackup} from '../src/lib/project-storage.js';
import {projectShops,shopProfile,summarizeShop} from '../src/lib/shops.js';
import {clearProjectPhotos} from '../src/ui/product-photos.js';
import {closeAllModals} from '../src/ui/modal.js';
import {mountShell} from '../src/ui/shell.js';
import {shopTools} from '../src/ui/shops.js';
import {applyTheme} from '../src/ui/theme.js';

function projectStorage(identity,doc,shop){
  let records=new Map();
  const cache=new Map();
  let files=new Map();
  if(doc){
    summarizeBackup(doc.backup);
    validateProjectLedger(doc.backup,shop?.currency);
    if(doc.backup.version!==1 || !Array.isArray(doc.entries) || !Array.isArray(doc.assets))
      throw Error('Invalid register project.');
    const generated=doc.layout==='generated';
    if(doc.layout!==undefined && !generated)throw Error('Invalid register layout.');
    for(const [key,value] of doc.entries){
      if(typeof key!=='string' || !/^pos:[a-z-]+:v1$/.test(key) || records.has(key))
        throw Error('Invalid register settings or catalog.');
      if(!generated){
        if(typeof value!=='string')throw Error('Invalid register settings or catalog.');
        JSON.parse(value);
      }
      records.set(key,value);
    }
    if(doc.assets.some(ref=>typeof ref?.path!=='string' || !ref.path.startsWith('pos-data/') || ref.path.split('/').includes('..')))
      throw Error('Invalid register file reference.');
    files=window.projectAttachments.unpack(doc.assets,doc.files);
    if(generated)records=restoreGeneratedRegister(doc.backup,doc.entries,files);
    for(const product of doc.backup.products)if(product.photo && !files.has('pos-data/product-images/'+product.id+'.jpg'))
      throw Error('Missing product photo.');
  }
  return {
    shop,
    get reviewCC(){return window.frameElement?.webosReviewPosTransfer;},
    user:{uuid:identity.owner,username:identity.displayName},
    records:{async get(key){return records.get(key)??null;},async set(key,value){records.set(key,value);}},
    cache:{getItem:key=>cache.get(key)??null,setItem:(key,value)=>cache.set(key,String(value)),removeItem:key=>cache.delete(key)},
    files:{
      async write(path,value){files.set(path,value instanceof Blob?value:new Blob([value],{type:'application/json'}));},
      async read(path){if(!files.has(path))throw Error('File not found');return files.get(path);},
      async delete(path){files.delete(path);},
      async readdir(dir){return [...files.keys()].filter(p=>p.startsWith(dir+'/')).map(path=>({name:path.slice(dir.length+1)}));}
    },
    async contents(){
      const assets=[...files].map(([path,blob])=>({path,size:blob.size,type:blob.type}));
      return {entries:[...records],assets,files:await window.projectAttachments.pack(assets,path=>files.get(path))};
    }
  };
}
async function prepareShop(identity,doc,profile){
  const storage=projectStorage(identity,doc,profile),store=new Store(storage);
  await store.init();
  if(doc && !sameRegisterBackup(await store.exportAll(),doc.backup))throw Error('Invalid register backup or receipt ledger.');
  return store;
}

async function shopSnapshot(store){
  await store.settleProject();
  return {backup:await store.exportAll(),...await store.project.contents()};
}

window.mountJsonProject({app:'point-of-sale',version:1,async prepare(doc,identity){
  const shops=[];
  for(const {profile,document} of projectShops(doc))shops.push(await prepareShop(identity,document,profile));
  let unmount,dirty,active;

  function watch(store){
    store.addEventListener('change',dirty);
    store.addEventListener('project-edit',dirty);
  }

  function show(store){
    unmount?.();
    clearProjectPhotos();
    active=store;
    useStore(store);
    applyTheme(store.settings.theme || 'system');
    history.replaceState(null,'',location.pathname+location.search+'#/');
    const tools=shopTools(shops,store,{switchShop,saveShop,report});
    unmount=mountShell(document.querySelector('#app'),tools);
  }

  async function switchShop(store){
    if(!closeAllModals())return;
    await active.settleProject();
    show(store);
  }

  async function saveShop(existing,fields){
    const current=existing?.project.shop;
    const profile=shopProfile({
      name:fields.name,
      zone:current?.zone ?? fields.zone,
      currency:existing?.settings.currency ?? fields.currency,
    },current?.id);
    if(shops.some(shop=>shop!==existing && shop.project.shop?.name.toLowerCase()===profile.name.toLowerCase())){
      throw new Error('A shop with that name already exists.');
    }
    await active.settleProject();
    if(existing){
      if(!current)validateProjectLedger(await existing.exportAll(),profile.currency);
      existing.project.shop=profile;
      if(!existing.settings.storeName)await existing.updateSettings({storeName:profile.name});
      show(existing);
    }else{
      const store=await prepareShop(identity,null,null);
      await store.updateSettings({storeName:profile.name,currency:profile.currency});
      store.project.shop=profile;
      shops.push(store);
      watch(store);
      show(store);
    }
    dirty();
  }

  function report(range){
    const now=Date.now();
    return Promise.all(shops.map(store=>summarizeShop(store,range,now)));
  }

  return {
    activate(change){
      dirty=change;
      shops.forEach(watch);
      show(shops[0]);
    },
    dispose(){
      for(const store of shops){
        store.removeEventListener('change',dirty);
        store.removeEventListener('project-edit',dirty);
      }
      unmount();
      clearProjectPhotos();
    },
    async snapshot(){
      const [primary,...rest]=await Promise.all(shops.map(async store=>({shop:store.project.shop,document:await shopSnapshot(store)})));
      return {
        ...primary.document,
        ...(primary.shop ? {shop:primary.shop} : {}),
        ...(rest.length ? {shops:rest} : {}),
      };
    },
  };
}});
