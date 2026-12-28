import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const [dir, sha, tag, phase] = process.argv.slice(2);
const read = name => readFile(path.join(dir, name), 'utf8');
const hash = createHash('sha256');
for await (const chunk of createReadStream(path.join(dir, 'AstriCut-x64.zip'))) hash.update(chunk);
const digest = hash.digest('hex');
assert.equal((await read('AstriCut-x64.sha256')).trim().toLowerCase(), digest);
assert.equal((await read('commit.txt')).trim(), sha);
for (const file of ['package.json', 'src/package.json']) {
    assert.equal('v' + JSON.parse(await readFile(file)).version, tag);
}
const packaged = JSON.parse(await read('windows-package.json'));
assert.deepEqual([packaged.sha, packaged.digest, packaged.rounds, packaged.cases], [sha, digest, 2, 16]);
assert.equal(packaged.signature, 'Valid', 'Distribution requires a signed candidate');
if (phase === 'publish') {
    const clean = JSON.parse(await read('windows11-qualification.json'));
    assert.deepEqual([clean.sha, clean.digest, clean.tag], [sha, digest, tag]);
    for (const key of ['standardUser', 'wslDisabled', 'noDevTools', 'offline', 'explorerLaunch',
        'fixturePassed', 'settingsPersisted', 'portsReleased']) assert.equal(clean[key], true, key);
    assert.match(clean.osBuild, /^Windows 11 .*x64/i);
    assert.ok(clean.operator && clean.evidence);
    assert.ok(['unavailable', 'upgrade and rollback passed'].includes(clean.priorProfile));
}
console.log(digest);
