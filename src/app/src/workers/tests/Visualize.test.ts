// The viewer draws vertices two at a time, each pair one line segment.
const segments = (content: string): number[][] => {
    const post = jest.fn();
    (globalThis as any).postMessage = post;
    jest.isolateModules(() => require('../Visualize.worker'));
    (globalThis as any).onmessage({
        data: { content, theme: new Map(), needsVisualization: true, activeVisualizer: 'primary' },
    });
    const { vertices, colorLen } = post.mock.calls
        .map(([message]) => message)
        .find(({ type }) => type === 'geometryReady');
    const v = Array.from(new Float32Array(vertices));
    expect(v.length % 6).toBe(0);
    expect(colorLen / 4).toBe(v.length / 3);
    return Array.from({ length: v.length / 6 }, (_, i) => v.slice(i * 6, i * 6 + 6));
};

const slot = `X-3.7696 F11.5
G3 X-3.7696 Y2.8473 I0 J0.0127
G1 X-3.7996
G3 X-3.7996 Y2.822 I0 J-0.0127
G1`;

it.each([
    ['short arcs', `G20 G90 G17\nG0 X-3.7996 Y2.822\nG1 Z-0.009 F5\n${slot} Z-0.0181\n${slot} Z-0.0271`],
    ['long arcs', 'G21 G90 G17\nG1 X10 Y0 F100\nG2 X-10 Y0 I-10 J0\nG3 X10 Y0 I10 J0\nG1 X20'],
    ['a full circle', 'G21 G90 G17\nG1 X10 Y0 F100\nG2 X10 Y0 I-10 J0\nG1 X20'],
    ['YZ arcs', 'G21 G90 G19\nG1 X5 Y0 F100\nG3 Y1 Z1 J0 K1\nG1 Y3'],
])('draws %s without gaps', (_, content) => {
    const all = segments(content);
    expect(all.length).toBeGreaterThan(5);
    all.slice(1).forEach((segment, i) =>
        segment.slice(0, 3).forEach((n, axis) =>
            // Fusion rounds arc centres to 0.0001 in, so ends can miss by about that.
            expect(Math.abs(n - all[i][axis + 3])).toBeLessThan(0.01),
        ),
    );
});
