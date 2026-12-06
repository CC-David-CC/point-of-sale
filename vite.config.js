import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({

  base: './',
  publicDir: false,
  plugins: [{
    name:'pos-hosted-assets',
    generateBundle() {
      const add = name => this.emitFile({type:'asset',fileName:name,source:readFileSync(join('public',name))});
      for (const name of ['manifest.json','favicon.ico','till-posting.mjs','self-checkout.mjs']) add(name);
      for (const folder of ['icons','legal']) for (const name of readdirSync(join('public',folder))) add(folder+'/'+name);
    },
  }],

  build: { target: 'es2022', cssTarget: 'safari15' },
  test: {
    environment: 'node',
    include: ['test/**/*.test.js'],
  },
});
