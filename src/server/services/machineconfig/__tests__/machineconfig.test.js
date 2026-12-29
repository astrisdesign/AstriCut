import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkBindings, checkMachine, findMachine, loadConfig, saveSetter } from '../index';

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astricut-config-'));
    process.env.ASTRICUT_CONFIG_DIR = dir;
    process.env.ASTRICUT_SHIPPED_CONFIG = path.resolve('config');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (id) => path.join(dir, 'machines', `${id}.json`);

test('seeds the shipped files and reads them', () => {
    const config = loadConfig();
    expect(config.problems).toEqual([]);
    expect(config.machines.map((m) => m.id)).toEqual(['shapeoko-5-pro', 'simulator']);
    expect(config.bindings.Home).toBe('home');
    expect(fs.existsSync(path.join(dir, 'keybindings.json'))).toBe(true);
});

test('keeps user edits and picks up added profiles', () => {
    loadConfig();
    const custom = { ...findMachine('simulator'), id: 'bench', name: 'Bench' };
    fs.writeFileSync(file('bench'), '\uFEFF' + JSON.stringify(custom));
    fs.writeFileSync(path.join(dir, 'keybindings.json'), JSON.stringify({ schema: 1, bindings: { H: 'home' } }));
    const config = loadConfig();
    expect(config.machines.map((m) => m.id)).toContain('bench');
    expect(config.bindings).toEqual({ h: 'home' });
});

test('names the invalid file and field, and falls back to the shipped copy', () => {
    loadConfig();
    const broken = { ...findMachine('simulator'), travel: { x: [0, -1], y: [-1, 0], z: [-1, 0] } };
    fs.writeFileSync(file('simulator'), JSON.stringify(broken));
    fs.writeFileSync(path.join(dir, 'keybindings.json'), '{');
    const config = loadConfig();
    expect(config.machines).toHaveLength(2);
    expect(config.bindings.Home).toBe('home');
    expect(config.problems).toHaveLength(2);
    expect(config.problems.join()).toMatch(/simulator\.json: travel\.x must be/);
});

test('refuses addresses off this computer, mismatched ids and unknown actions', () => {
    const machine = JSON.parse(fs.readFileSync('config/machines/simulator.json', 'utf8'));
    expect(() => checkMachine({ ...machine, connection: { host: '192.168.1.5', port: 23 } }, 'simulator')).toThrow('connection.host');
    expect(() => checkMachine(machine, 'other')).toThrow('id must be');
    expect(() => checkBindings({ schema: 1, bindings: { q: 'jump' } })).toThrow('bindings["q"]');
    expect(() => checkBindings({ schema: 1, bindings: { x: 'zero-x', X: 'home' } })).toThrow('bound once');
    expect(checkBindings({ schema: 1, bindings: { 'alt+shift+s': 'spindle', Space: 'pause', '+': 'home' } }))
        .toEqual({ 'Shift+Alt+s': 'spindle', ' ': 'pause', '+': 'home' });
    expect(() => checkBindings({ schema: 1, bindings: { 'Shift+S': 'spindle' } })).toThrow('Ctrl or Alt');
});

test('saves setter coordinates to the user file only when they are valid', () => {
    expect(saveSetter('simulator', { x: -10, y: -20, approachZ: -30 }).bitSetter).toMatchObject({ x: -10, y: -20, approachZ: -30, seekFeed: 800 });
    expect(findMachine('simulator').bitSetter.x).toBe(-10);
    expect(() => saveSetter('simulator', { x: 5, y: -20, approachZ: -30 })).toThrow('within travel.x');
    expect(findMachine('simulator').bitSetter.x).toBe(-10);
});
