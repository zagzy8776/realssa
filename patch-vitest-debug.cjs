const fs = require('fs');
const src = fs.readFileSync('node_modules/vitest/vitest.mjs', 'utf8');
const patched = src + `
process.on("exit", (code) => console.log("VITEST_EXIT:", code));
process.on("uncaughtException", (err) => { console.log("VITEST_UNCAUGHT:", err.message); console.log(err.stack); });
process.on("unhandledRejection", (reason) => { console.log("VITEST_REJECT:", reason); });
`;
fs.writeFileSync('node_modules/vitest/vitest.mjs', patched);
console.log('Patched vitest.mjs with debug handlers');