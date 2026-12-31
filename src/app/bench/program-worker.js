import { inspectProgram } from './program-checks.mjs';
import { indexLines } from './line-resume.mjs';

self.onmessage = ({ data: text }) => {
    const lines = text.split(/\r\n|[\r\n]/);
    const numbered = new Map(), mapping = [];
    lines.forEach((line, i) => {
        if (line.trim()) mapping.push(i);
        const match = /^\s*N(\d+)\s*(?=[A-Z])/i.exec(line);
        if (match) {
            const n = Number(match[1]);
            numbered.set(n, numbered.has(n) ? null : i);
        }
    });
    self.postMessage({ program: inspectProgram(text), lookup: indexLines(lines), numbered, mapping });
};
