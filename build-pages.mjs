// Cloudflare Pages output: dist/. Only the default fetch handler is an entry
// point. The source also exports constants and helpers for Node tests.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist',{recursive:true,force:true});
await mkdir('dist',{recursive:true});
for (const asset of ['_headers','index.html', 'intro','christmas-2026.js', 'snow.js','video-save.js','video-save.css', 'jx-motion.css', 'jx-motion.js','closure-walk.svg','rossi-walk.svg','rossi-pet.svg','rossi-click.js','jiexi.css','coast.css','coast.js','rossi-coast.webp','skins.css','skins.js','closure.webp','closure-motion.js','closure-actor.webp','closure-pet.webp','closure-plate.webp','og.png','pet-chat.js','ytmerge.js','server-status.js','fonts','ffmpeg']) {
  await cp(asset,'dist/'+asset,{recursive:true});
}
await build({
  stdin:{contents:"export { default } from './_worker.js';",resolveDir:process.cwd()},
  bundle:true,format:'esm',platform:'neutral',target:'es2022',outfile:'dist/_worker.js'
});
