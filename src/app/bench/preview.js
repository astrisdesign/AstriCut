// Geometry comes from the unmodified gSender visualization worker in millimetres.
let worker;
export function drawPreview(text, onGeometry, onFailure) {
    worker?.terminate();
    worker = new Worker('/visualize.js');
    worker.onerror = (event) => onFailure(event.message);
    worker.onmessage = ({ data }) => {
        if (data.type !== 'geometryReady') return;
        const vertices = new Float32Array(data.vertices, 0, data.verticesLen);
        const points = [];
        let xmin = Infinity,
            ymin = Infinity,
            xmax = -Infinity,
            ymax = -Infinity;
        for (let i = 0; i < vertices.length; i += 3) {
            const x = vertices[i],
                y = -vertices[i + 1];
            xmin = Math.min(xmin, x);
            xmax = Math.max(xmax, x);
            ymin = Math.min(ymin, y);
            ymax = Math.max(ymax, y);
            points.push(x.toFixed(4) + ',' + y.toFixed(4));
        }
        if (!points.length) return onFailure('No motion to preview.');
        onGeometry({
            points,
            bounds: [xmin, ymin, xmax, ymax],
            units: data.info.fileModal === 'G20' ? 'in' : 'mm',
        });
    };
    worker.postMessage({
        content: text,
        needsVisualization: true,
        activeVisualizer: 'primary',
        isSecondary: false,
    });
}
