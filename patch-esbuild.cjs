const fs = require('fs');
const path = require('path');

const mainPath = path.join('node_modules', 'vite', 'node_modules', 'esbuild', 'lib', 'main.js');
let src = fs.readFileSync(mainPath, 'utf8');

// Find the actual exe path within vite's nested esbuild
const exePath = path.resolve(
  'node_modules', 'vite', 'node_modules', 'esbuild',
  'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe'
);

console.log('exePath:', exePath);
console.log('exists:', fs.existsSync(exePath));

const oldLine = 'var ESBUILD_BINARY_PATH = process.env.ESBUILD_BINARY_PATH || ESBUILD_BINARY_PATH;';
const newLine = `var ESBUILD_BINARY_PATH = process.env.ESBUILD_BINARY_PATH || "${exePath.replace(/\\/g, '\\\\')}" || ESBUILD_BINARY_PATH;`;

if (src.includes(oldLine)) {
  src = src.replace(oldLine, newLine);
  fs.writeFileSync(mainPath, src);
  console.log('Patched esbuild main.js');
  const check = fs.readFileSync(mainPath, 'utf8');
  const idx = check.indexOf('var ESBUILD_BINARY_PATH');
  console.log('Result:', check.substring(idx, idx + 250));
} else {
  console.log('Pattern not found, searching...');
  const idx = src.indexOf('ESBUILD_BINARY_PATH');
  console.log(src.substring(idx - 50, idx + 200));
}