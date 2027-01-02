import { estimate } from './run-time.mjs';

// The program comes once. After that only the machine's settings and overrides change.
let text;
self.onmessage = ({ data }) => {
    text = data.text ?? text;
    const table = estimate(text, data.machine);
    self.postMessage(table, [table.start, table.end, table.moves, table.sends].map((list) => list.buffer));
};
