// esbuild: site/words.js -> ../web/words.js (committed: the website needs no build). Run again when src/seal.js changes its derivation.
import { build } from 'esbuild'
await build({ entryPoints: ['site/words.js'], outfile: '../web/words.js', bundle: true, minify: true, format: 'iife', globalName: 'talklineWords', target: 'es2022', legalComments: 'inline', logLevel: 'info', banner: { js: '// Made from talkline/package/site/words.js. @noble/hashes, MIT, (c) Paul Miller.' } })
