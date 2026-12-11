import {cp,mkdir} from 'node:fs/promises';
import {build} from 'esbuild';
await mkdir('dist',{recursive:true});
await cp('public','dist',{recursive:true,filter:(p)=>!p.endsWith('.example.js')});
await build({entryPoints:['src/app.js','src/firebase-messaging-sw.js'],bundle:true,format:'iife',outdir:'dist',target:'es2020',minify:true});
