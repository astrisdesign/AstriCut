const fs = require('node:fs');
const path = require('node:path');
const { buildSync } = require('esbuild');

const app = path.resolve(process.argv[2]);
const out = path.join(app, 'relay');
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync('relay/start-grbltap.cmd', path.join(app, 'start-grbltap.cmd'));
fs.copyFileSync(process.execPath, path.join(out, 'node.exe'));
fs.copyFileSync(path.join(path.dirname(process.execPath), 'LICENSE'), path.join(out, 'Node-LICENSE.txt'));
for (const name of ['launch.cjs', 'trace.cjs']) fs.copyFileSync('relay/' + name, path.join(out, name));
// Bundle the JS dependency tree and pin the native loader to the shipped x64 N-API binary.
fs.copyFileSync('node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node',
    path.join(out, 'serialport.node'));
buildSync({
    entryPoints: ['relay/owner.cjs'], platform: 'node', bundle: true,
    alias: { 'node-gyp-build': path.resolve('relay/native.cjs') },
    external: ['./serialport.node', './trace.cjs'], outfile: path.join(out, 'owner.cjs'),
});
