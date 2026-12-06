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
    const {installSelfCheckout} = await import('./native/self-checkout.mjs');
    await installTeamProjects(view,context,controller.signal,manifest);
    if (!context.valid() || controller.signal.aborted) return;
    const editor = view.element.querySelector('.binary-studio-native');
    Object.defineProperty(editor,'webosReviewPosTransfer',{value:async (reference,principal) => {
      if (controller.signal.aborted || !context.valid()) throw Error('Sign in again to verify the transfer.');
      const {acceptedRevision} = view.inspect();
      if (!acceptedRevision) throw Error('Save and connect the register before taking CodiCoin.');
      const review = await context.files.request('till-review-cc',{resource:manifest.id,project:acceptedRevision.split('.')[0],
        revision:acceptedRevision,reference,principal});
      if (review.issue) throw Error(review.issue);
      return review;
    }});
    installTillPosting(view,host,context,controller.signal,projectStore,accountingProjects);
    installSelfCheckout(view,context,controller.signal);
  }).catch(error => {
    if (!controller.signal.aborted && ![403,404].includes(error.status)) console.warn('Till controls unavailable.',error.message);
  });
  return view;
}
