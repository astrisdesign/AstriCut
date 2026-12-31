const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { fork } = require('node:child_process');
const { createHash } = require('node:crypto');

const files = ['node.exe', 'owner.cjs', 'trace.cjs', 'serialport.node'];
function version() {
    const hash = createHash('sha256');
    for (const name of files) hash.update(fs.readFileSync(path.join(__dirname, name)));
    return hash.digest('hex').slice(0, 20);
}

function launch(root, device, port) {
    const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\AstriCut-relay-' + port : path.join(root, 'status-' + port);
    const check = net.connect(pipe);
    let reply = '';
    check.setEncoding('utf8').on('data', chunk => { reply += chunk; });
    check.on('end', () => {
        const status = JSON.parse(reply);
        console.log(reply.trim());
        if (device !== 'status' && device !== status.device) {
            throw Error('Relay already owns ' + status.device);
        }
    });
    check.on('error', error => {
        if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
        if (device === 'status') throw Error('No AstriCut relay running');
        const cwd = path.join(root, version());
        if (!fs.existsSync(cwd)) {
            fs.mkdirSync(root, { recursive: true });
            const temp = fs.mkdtempSync(path.join(root, 'stage-'));
            try {
                for (const name of files) fs.copyFileSync(path.join(__dirname, name), path.join(temp, name));
                fs.renameSync(temp, cwd);
            } catch (err) {
                fs.rmSync(temp, { recursive: true, force: true });
                if (!fs.existsSync(cwd)) throw err;
            }
        }
        const child = fork(path.join(cwd, 'owner.cjs'), [device, String(port), pipe], {
            cwd, execPath: path.join(cwd, 'node.exe'), detached: true, windowsHide: true,
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child.once('exit', () => { process.exitCode = 1; });
        child.once('message', message => {
            console.log(message);
            if (!message.startsWith('{')) process.exitCode = 1;
            child.disconnect();
            child.unref();
        });
    });
}
if (require.main === module) {
    const [device = 'COM15', port = 23] = process.argv.slice(2);
    if (device === 'version') console.log(version());
    else launch(path.join(process.env.LOCALAPPDATA, 'AstriCut', 'relay'), device, port);
}
module.exports = launch;
