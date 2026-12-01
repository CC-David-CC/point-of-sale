import {createAppProjectStore, mountBinaryStudio} from './binary-studio.mjs';
import manifest from './app.json' with {type:'json'};

const projectStore = createAppProjectStore({resource:manifest.id,name:manifest.name,maxBytes:32*1024*1024});
const accountingProjects = createAppProjectStore({resource:'accounting',name:'Accounting',maxBytes:32*1024*1024});

export function mount(host) {
  const view = mountBinaryStudio(host, {
    name:manifest.name, extension:manifest.extension, openExtensions:[manifest.extension],
    browserSession:true, scopedStorage:true, projectStore,
  });
  if (host.session().public.kind !== 'registered') return view;
  const controller = new AbortController();
  const dispose = view.dispose;
  view.dispose = () => { controller.abort(); dispose(); };
  view.ready.then(async () => {
    const context = await host.storage.workspaceFileContext();
    if (!context.valid() || controller.signal.aborted) return;
    const {installTeamProjects} = await import('./team-projects.mjs');
    const {installTillPosting} = await import('./native/till-posting.mjs');
    await installTeamProjects(view,context,controller.signal,manifest);
    if (context.valid() && !controller.signal.aborted) installTillPosting(view,host,context,controller.signal,projectStore,accountingProjects);
  }).catch(error => {
    if (!controller.signal.aborted && ![403,404].includes(error.status)) console.warn('Till controls unavailable.',error.message);
  });
  return view;
}
