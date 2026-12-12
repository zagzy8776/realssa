const fs = require('fs');
const p = 'node_modules/vite/node_modules/esbuild/lib/main.js';
let src = fs.readFileSync(p, 'utf8');
const count = (src.match(/0\.21\.5/g) || []).length;
console.log('Occurrences of 0.21.5:', count);
src = src.replace(/0\.21\.5/g, '0.28.2');
fs.writeFileSync(p, src);
console.log('Replaced all 0.21.5 -> 0.28.2');