// Development launcher for Windows and Linux: simulator, API, Vite and the window.
// Vite reloads the view after an edit. Restart this after a server edit.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { simulator } from '../emulator/simulator.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
process.chdir(root);
const home = process.env.APPDATA || path.join(process.env.HOME, '.config');
const env = { ...process.env, NODE_ENV: 'development' };
env.ASTRICUT_CONFIG_DIR ||= path.join(home, 'AstriCut', 'config');
const children = [];
const run = (exe, args, options = {}) => {
    const child = spawn(exe, args, { stdio: 'inherit', env, ...options });
    children.push(child);
    return child;
};
const finished = (child) => new Promise((resolve, reject) =>
    child.on('exit', (code) => (code ? reject(Error('Build step failed: ' + code)) : resolve())));
const answers = async (url) => {
    for (let i = 0; i < 150; i++) {
        try {
            if ((await fetch(url)).ok) return;
        } catch {}
        await new Promise((r) => setTimeout(r, 200));
    }
    throw Error('No answer from ' + url);
};
function stop(code = 0) {
    for (const child of children) child.kill();
    process.exit(code);
}
process.on('SIGINT', () => stop());
try {
    for (const args of [['esbuild.config.js', '--prebuild-only'], ['esbuild.config.js', '--target=all'], ['bench/build-preview.cjs']])
        await finished(run(process.execPath, args));
    await simulator({ record: false });
    run(process.execPath, ['bin/gsender', '-H', '127.0.0.1', '-p', '8106']);
    run(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js')], { cwd: 'src/app' });
    await Promise.all([
        answers('http://127.0.0.1:8106/socket.io/?EIO=4&transport=polling'),
        answers('http://127.0.0.1:5176'),
    ]);
    run(require('electron'), ['bench/window.cjs']).on('exit', (code) => stop(code || 0));
} catch (err) {
    console.error(err.message);
    stop(1);
}
