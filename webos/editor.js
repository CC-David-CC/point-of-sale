import '../src/styles/index.css';
import {Store,useStore} from '../src/lib/store.js';
import {summarizeBackup} from '../src/lib/backup.js';
import {clearProjectPhotos} from '../src/ui/product-photos.js';
import {mountShell} from '../src/ui/shell.js';
import {applyTheme} from '../src/ui/theme.js';

function projectStorage(identity,doc){
  const records=new Map(),cache=new Map();
  let files=new Map();
  if(doc){
    summarizeBackup(doc.backup);
    if(doc.backup.version!==1 || !Array.isArray(doc.entries) || !Array.isArray(doc.assets))
      throw Error('Invalid register project.');
    for(const [key,value] of doc.entries){
      if(typeof key!=='string' || !/^pos:[a-z-]+:v1$/.test(key) || records.has(key) || typeof value!=='string')
        throw Error('Invalid register settings or catalog.');
      JSON.parse(value);records.set(key,value);
    }
    if(doc.assets.some(ref=>typeof ref?.path!=='string' || !ref.path.startsWith('pos-data/') || ref.path.split('/').includes('..')))
      throw Error('Invalid register file reference.');
    files=window.projectAttachments.unpack(doc.assets,doc.files);
    for(const product of doc.backup.products)if(product.photo && !files.has('pos-data/product-images/'+product.id+'.jpg'))
      throw Error('Missing product photo.');
    for(const sales of Object.values(doc.backup.sales))for(const receipt of sales){
      if(!receipt?.id || !Number.isFinite(receipt.number) || !Number.isFinite(receipt.total) || !Array.isArray(receipt.lines) || receipt.lines.some(line=>typeof line?.name!=='string'))
        throw Error('Invalid register receipt.');
    }
  }
  return {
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
function dataset(backup){const {exportedAt,...rest}=backup;return JSON.stringify(rest);}
window.mountJsonProject({app:'point-of-sale',version:1,async prepare(doc,identity){
  const storage=projectStorage(identity,doc),store=new Store(storage);
  await store.init();
  if(doc && dataset(await store.exportAll())!==dataset(doc.backup))throw Error('Invalid register backup or receipt ledger.');
  let unmount,dirty;
  return {
    activate(change){useStore(store);dirty=change;applyTheme(store.settings.theme || 'system');
      history.replaceState(null,'',location.pathname+location.search+'#/');
      unmount=mountShell(document.querySelector('#app'));store.addEventListener('change',dirty);store.addEventListener('project-edit',dirty);
    },
    dispose(){store.removeEventListener('change',dirty);store.removeEventListener('project-edit',dirty);unmount();clearProjectPhotos();},
    async snapshot(){await store.settleProject();const backup=await store.exportAll();return {backup,...await storage.contents()};}
  };
}});
