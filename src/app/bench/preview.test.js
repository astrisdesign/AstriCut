import { viewer } from './preview.js';

const WIDTH = 600, HEIGHT = 400;
let worker, canvas, ctx, camera, selection, post;

beforeAll(() => {
    post = jest.fn();
    globalThis.postMessage = post;
    jest.isolateModules(() => require('../src/workers/Visualize.worker'));
    worker = globalThis.onmessage;
    globalThis.ResizeObserver = class { observe() {} };
});
beforeEach(() => {
    ctx = new Proxy({ arc: jest.fn() }, { get: (target, name) => target[name] ?? (() => {}), set: () => true });
    canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { value: WIDTH }, clientHeight: { value: HEIGHT } });
    canvas.getContext = () => ctx;
    canvas.setPointerCapture = () => {};
    // The canvas does not start at the corner of the page.
    canvas.getBoundingClientRect = () => ({ left: 30, top: 50 });
    selection = jest.fn();
    camera = viewer(canvas, selection);
});

function load(text) {
    post.mockClear();
    worker({ data: { content: text, theme: new Map(), needsVisualization: true, activeVisualizer: 'primary' } });
    const data = post.mock.calls.map(([message]) => message).find(({ type }) => type === 'geometryReady');
    const vertices = new Float32Array(data.vertices);
    const points = { mm: new Float64Array(data.points), vertex: new Uint32Array(data.pointVertices) };
    camera.load(vertices, new Float32Array(data.colorArrayBuffer), new Uint32Array(data.frames), points);
    camera.fit('Top');
    return { vertices, points };
}
const list = ({ points }) => Array.from(points.vertex, (_, n) => Array.from(points.mm.slice(3 * n, 3 * n + 3)));
// Where the Top view draws a position, on the page.
function top(vertices, x, y) {
    const axis = (a) => Array.from(vertices).filter((_, i) => i % 3 === a);
    const [low, high] = [Math.min, Math.max].map((f) => [0, 1, 2].map((a) => axis(a).reduce((p, n) => f(p, n))));
    const s = Math.min(WIDTH, HEIGHT) * 0.41 / (Math.hypot(...high.map((n, i) => n - low[i])) / 2);
    return [30 + WIDTH / 2 + s * (x - (low[0] + high[0]) / 2), 50 + HEIGHT / 2 - s * (y - (low[1] + high[1]) / 2)];
}
function fire(type, [x, y], options = {}) {
    // jsdom has no pointer events.
    canvas['on' + type]({ clientX: x, clientY: y, pointerId: 1, button: 0, shiftKey: false, ...options });
}
function press(path, options) {
    fire('pointerdown', path[0], options);
    for (const at of path.slice(1)) fire('pointermove', at, options);
    fire('pointerup', path.at(-1), options);
    fire('lostpointercapture', path.at(-1));
}
const click = (at) => press([at]);
const last = () => selection.mock.calls.at(-1)?.[0];

test('a click selects the nearest vertex in reach and draws a dot on it', () => {
    const { vertices } = load('G21 G90\nG0 X0 Y0\nG1 X40 Y0 F100\nG1 X40 Y30');
    const [x, y] = top(vertices, 40, 30);
    click([x - 5, y + 4]);
    expect(last()).toEqual([40, 30, 0]);
    camera.fit();
    expect(ctx.arc.mock.calls.at(-1)[0]).toBeCloseTo(x - 30, 3);
    expect(ctx.arc.mock.calls.at(-1)[1]).toBeCloseTo(y - 50, 3);
    click(top(vertices, 40, 0));
    expect(last()).toEqual([40, 0, 0]);
    // The middle of a move is not a vertex.
    click(top(vertices, 40, 15));
    expect(last()).toBeNull();
    ctx.arc.mockClear();
    camera.fit();
    expect(ctx.arc).not.toHaveBeenCalled();
});

test('the vertex nearest the viewer wins where several are drawn on one spot', () => {
    const { vertices } = load('G21 G90\nG1 X10 Y10 Z-3 F100\nG1 Z8\nG1 Z2\nG1 X30');
    click(top(vertices, 10, 10));
    expect(last()).toEqual([10, 10, 8]);
});

test.each([
    ['G17', 'G2 X0 Y-10 I-10 J0', [10, 0, 0], [0, -10, 0]],
    ['G17', 'G2 X10 Y0 I-10 J0', [10, 0, 0], [10, 0, 0]],
    ['G17', 'G3 X-10 Y0 R10', [10, 0, 0], [-10, 0, 0]],
    ['G18', 'G2 X0 Z10 I-10 K0', [10, 0, 0], [0, 0, 10]],
])('only the ends of an arc are vertices: %s %s', (plane, arc, from, to) => {
    const loaded = load(`G21 G90 ${plane}\nG1 X10 Y0 F100\n${arc}`);
    expect(loaded.vertices.length / 3).toBeGreaterThan(8);
    expect(list(loaded)).toEqual([[0, 0, 0], from, to]);
    loaded.points.vertex.forEach((v, n) =>
        list(loaded)[n].forEach((mm, axis) => expect(loaded.vertices[3 * v + axis]).toBeCloseTo(mm, 4)));
});

test('a click on an interpolated arc point selects nothing', () => {
    const { vertices } = load('G21 G90\nG1 X10 Y0 F100\nG3 X-10 Y0 I-10 J0');
    click(top(vertices, 0, 10));
    expect(selection).not.toHaveBeenCalled();
});

test('coordinates keep the precision of the program and are its own numbers', () => {
    const loaded = load('G20 G90 G54\nG1 X48.12345 Y0 F10\nG21 G55\nG1 X1222.3455 Y-0.0005\nG91\nG1 X0.1\nG90\nG92 X5\nG1 X6');
    const all = list(loaded);
    expect(all[1][0] / 25.4).toBeCloseTo(48.12345, 10);
    expect(all[2]).toEqual([1222.3455, -0.0005, 0]);
    expect(all[3][0]).toBeCloseTo(1222.4455, 10);
    // G92 renames the position. The path goes on from where it was drawn.
    expect(all[4][0]).toBe(6);
    expect(loaded.vertices[3 * loaded.points.vertex[4]]).toBeCloseTo(1223.4455, 3);
});

test('a drag never selects or clears, even when it returns to its start', () => {
    const { vertices } = load('G21 G90\nG1 X40 Y0 F100\nG1 X40 Y30');
    const [x, y] = top(vertices, 40, 30);
    press([[x, y], [x + 20, y], [x, y]]);
    press([[x, y], [x + 5, y]]);
    press([[x, y]], { shiftKey: true });
    press([[x, y]], { button: 2 });
    expect(selection).not.toHaveBeenCalled();
    camera.fit('Top');
    // A hand that shakes still clicks, on what was under the pointer when pressed.
    press([[x, y], [x + 2, y + 2]]);
    expect(last()).toEqual([40, 30, 0]);
    press([[35, 55], [75, 55]]);
    expect(last()).toEqual([40, 30, 0]);
    expect(selection).toHaveBeenCalledTimes(1);
});

test('empty space, another program and no program clear the selection', () => {
    const text = 'G21 G90\nG1 X40 Y0 F100\nG1 X40 Y30';
    for (const clear of [() => click([35, 55]), () => load(text), () => camera.clear()]) {
        const { vertices } = load(text);
        click(top(vertices, 40, 30));
        expect(last()).toEqual([40, 30, 0]);
        clear();
        expect(last()).toBeNull();
    }
    click([300, 200]);
    expect(last()).toBeNull();
});

test('picks among 200,000 vertices without a visible wait', () => {
    const count = 200000;
    const { points } = load('G21 G90\n' + Array.from({ length: count }, (_, i) =>
        `G1 X${(i % 500) / 5} Y${Math.floor(i / 500) / 5} F100`).join('\n'));
    expect(points.vertex.length).toBe(count + 1);
    const at = top([0, 0, 0, 99.8, 79.8, 0], 99.8, 79.8);
    const begun = performance.now();
    click(at);
    expect(performance.now() - begun).toBeLessThan(500);
    expect(last()).toEqual([99.8, 79.8, 0]);
});
