const fs = require('fs');
const path = require('path');

const mainPath = path.join('node_modules', 'vite', 'node_modules', 'esbuild', 'lib', 'main.js');
let src = fs.readFileSync(mainPath, 'utf8');

// Patch the hardcoded version string "0.21.5" to "0.28.2" to match the available binary
const oldVersion = '"0.21.5"';
const newVersion = '"0.28.2"';

// Replace the version in the spawn call: --service=${"0.21.5"}
const before = src;
src = src.replace(
  /--service=\$\{"0\.21\.5"\}/g,
  `--service=\${${newVersion}}`
);

// Also replace the version variable declaration
src = src.replace(
  /var version = "0\.21\.5"/g,
  'var version = "0.28.2"'
);

if (src !== before) {
  fs.writeFileSync(mainPath, src);
  console.log('Patched esbuild version from 0.21.5 to 0.28.2');
  
  // Verify
  const check = fs.readFileSync(mainPath, 'utf8');
  const idx = check.indexOf('--service=');
  console.log('Service version context:', check.substring(idx, idx + 50));
  const vIdx = check.indexOf('var version');
  console.log('Version var:', check.substring(vIdx, vIdx + 30));
} else {
  console.log('No changes made');
}