/*
 * AstriCut machine profiles and key bindings.
 * Copyright (C) 2026 Astris Design. GPL-3.0-only, see LICENSE.
 *
 * Shipped files are copied to the user's folder once and read from there.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const AXES = ['x', 'y', 'z'];
const ACTIONS = [
    'home', 'zero-x', 'zero-y', 'zero-z', 'zero-all', 'jog-mode', 'pause', 'spindle',
    ...AXES.flatMap((axis) => [`jog-${axis}-minus`, `jog-${axis}-plus`]),
    ...Array.from({ length: 9 }, (_, i) => `jog-speed-${i + 1}`),
];

export const userDir = () => process.env.ASTRICUT_CONFIG_DIR || path.join(os.homedir(), '.astricut', 'config');
const shippedDir = () => process.env.ASTRICUT_SHIPPED_CONFIG || path.join(__dirname, 'config');

function need(condition, field, expected) {
    if (!condition) throw new Error(`${field} must be ${expected}`);
}
const number = (value) => typeof value === 'number' && Number.isFinite(value);
const text = (value) => typeof value === 'string' && value.trim() !== '';

export function checkMachine(machine, id) {
    need(machine && typeof machine === 'object' && !Array.isArray(machine), 'file', 'a JSON object');
    need(machine.schema === 1, 'schema', '1');
    need(machine.id === id, 'id', `"${id}", the file name`);
    need(text(machine.name), 'name', 'text');
    need(typeof machine.simulated === 'boolean', 'simulated', 'true or false');
    const { connection, travel, home, jogSpeeds, bitSetter, controllerSettings } = machine;
    need(connection?.host === '127.0.0.1', 'connection.host', '"127.0.0.1"');
    need(Number.isInteger(connection.port) && connection.port > 0 && connection.port < 65536, 'connection.port', 'a port number');
    need(connection.hint === undefined || typeof connection.hint === 'string', 'connection.hint', 'text');
    for (const axis of AXES) {
        const range = travel?.[axis];
        need(Array.isArray(range) && range.length === 2 && range.every(number) && range[0] < range[1],
            `travel.${axis}`, '[lowest, highest] in mm');
        need(number(home?.[axis]), `home.${axis}`, 'a number in mm');
    }
    need(Array.isArray(jogSpeeds) && jogSpeeds.length > 0 && jogSpeeds.length < 10, 'jogSpeeds', 'a list of 1 to 9 speeds');
    jogSpeeds.forEach((speed, i) => {
        need(text(speed?.name), `jogSpeeds[${i}].name`, 'text');
        need(number(speed.stepInches) && speed.stepInches > 0, `jogSpeeds[${i}].stepInches`, 'a positive number');
        need(speed.inchesPerMinute === 'max' || (number(speed.inchesPerMinute) && speed.inchesPerMinute > 0),
            `jogSpeeds[${i}].inchesPerMinute`, 'a positive number or "max"');
    });
    need(new Set(jogSpeeds.map((speed) => speed.name)).size === jogSpeeds.length, 'jogSpeeds', 'uniquely named');
    need(jogSpeeds.some((speed) => speed.name === machine.defaultJogSpeed), 'defaultJogSpeed', 'the name of a jog speed');
    for (const field of ['x', 'y', 'approachZ', 'clearanceZ', 'lowestZ'])
        need(number(bitSetter?.[field]), `bitSetter.${field}`, 'a number in mm');
    for (const field of ['seekFeed', 'probeFeed', 'backoff', 'probeTravel'])
        need(number(bitSetter[field]) && bitSetter[field] > 0, `bitSetter.${field}`, 'a positive number');
    for (const [field, axis] of [['x', 'x'], ['y', 'y'], ['approachZ', 'z'], ['clearanceZ', 'z']])
        need(bitSetter[field] >= travel[axis][0] && bitSetter[field] <= travel[axis][1], `bitSetter.${field}`, `within travel.${axis}`);
    need(bitSetter.lowestZ < bitSetter.approachZ, 'bitSetter.lowestZ', 'below bitSetter.approachZ');
    for (const [name, value] of Object.entries(controllerSettings || {}))
        need(/^\$\d+$/.test(name) && number(value), `controllerSettings.${name}`, 'a Grbl setting with a number');
    return machine;
}

// "shift+alt+s" becomes "Shift+Alt+s". Space may be written out.
function keyName(text) {
    const [, held, key] = /^((?:(?:ctrl|shift|alt)\+)*)(.+)$/i.exec(text) || [];
    const has = (name) => new RegExp(`\\b${name}\\+`, 'i').test(held);
    const names = ['Ctrl', 'Shift', 'Alt'].filter(has);
    need(names.join() !== 'Shift', `bindings["${text}"]`, 'combined with Ctrl or Alt when it uses Shift');
    return names.map((name) => name + '+').join('') + (/^space$/i.test(key) ? ' ' : key.length === 1 ? key.toLowerCase() : key);
}

export function checkBindings(file) {
    need(file?.schema === 1, 'schema', '1');
    need(file.bindings && typeof file.bindings === 'object' && !Array.isArray(file.bindings), 'bindings', 'an object');
    const seen = {};
    for (const [key, action] of Object.entries(file.bindings)) {
        need(ACTIONS.includes(action), `bindings["${key}"]`, `one of ${ACTIONS.join(', ')}`);
        need(key, 'bindings', 'named keys');
        const normal = keyName(key);
        need(!(normal in seen), `bindings["${key}"]`, 'bound once');
        seen[normal] = action;
    }
    return seen;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const jsonFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : []);

// Rereads every file, so an edit takes effect on the next load.
export function loadConfig() {
    const dir = userDir();
    const shipped = shippedDir();
    const problems = [];
    try {
        fs.mkdirSync(path.join(dir, 'machines'), { recursive: true });
        for (const name of ['README.md', 'keybindings.json', ...jsonFiles(path.join(shipped, 'machines')).map((file) => path.join('machines', file))]) {
            const target = path.join(dir, name);
            if (!fs.existsSync(target)) fs.copyFileSync(path.join(shipped, name), target);
        }
    } catch (err) {
        problems.push(`Cannot prepare ${dir}: ${err.message}`);
    }
    const read = (name, check) => {
        for (const [root, fallback] of [[dir, false], [shipped, true]]) {
            const file = path.join(root, name);
            if (fallback && !fs.existsSync(file)) return null;
            try {
                return check(readJson(file));
            } catch (err) {
                problems.push(`${file}: ${err.message}`);
            }
        }
        return null;
    };
    const names = new Set([...jsonFiles(path.join(shipped, 'machines')), ...jsonFiles(path.join(dir, 'machines'))]);
    const machines = [...names]
        .map((name) => read(path.join('machines', name), (json) => checkMachine(json, path.basename(name, '.json'))))
        .filter(Boolean);
    return { dir, machines, bindings: read('keybindings.json', checkBindings) || {}, problems };
}

export const findMachine = (id) => loadConfig().machines.find((machine) => machine.id === id);

export function saveSetter(id, { x, y, approachZ } = {}) {
    const machine = findMachine(id);
    if (!machine) throw new Error(`Unknown machine profile: ${id}`);
    const next = checkMachine({ ...machine, bitSetter: { ...machine.bitSetter, x, y, approachZ } }, id);
    const file = path.join(userDir(), 'machines', `${id}.json`);
    fs.writeFileSync(`${file}.new`, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(`${file}.new`, file);
    return next;
}
