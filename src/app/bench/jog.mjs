// Jog arithmetic. Positions are machine millimetres, feeds mm/min.
export const AXES = ['x', 'y', 'z'];

const round = (value) => Number(value.toFixed(3));

// Feed along `vector`. No axis exceeds its controller rate ($110-$112).
// Null means the speed is "max" and the controller has not reported its rates.
export function jogFeed(vector, speed, rates) {
    const moving = AXES.filter((axis) => vector[axis]);
    const length = Math.hypot(...moving.map((axis) => vector[axis]));
    let feed = speed.inchesPerMinute === 'max' ? Infinity : speed.inchesPerMinute * 25.4;
    for (const axis of moving)
        if (rates[axis] > 0) feed = Math.min(feed, (rates[axis] * length) / Math.abs(vector[axis]));
    return Number.isFinite(feed) ? Math.floor(feed * 10) / 10 : null;
}

// One step per held axis, shortened where it would pass a travel limit.
export function stepMove(position, vector, step, travel, limited) {
    const move = {};
    for (const axis of AXES) {
        if (!vector[axis]) continue;
        const room = vector[axis] > 0 ? travel[axis][1] - position[axis] : position[axis] - travel[axis][0];
        const distance = limited(axis, vector[axis]) ? Math.min(step, Math.max(0, room)) : step;
        if (round(distance) > 0) move[axis] = round(distance * vector[axis]);
    }
    return move;
}

// Machine target of a held jog: a 45 degree line that ends at the first limit.
// An axis already at its limit drops out, so the other can continue.
// An axis without a known limit gets its full travel from here.
export function holdTarget(position, vector, travel, limited = () => true) {
    const room = {};
    for (const axis of AXES) {
        if (!vector[axis]) continue;
        const left = !limited(axis, vector[axis]) ? travel[axis][1] - travel[axis][0]
            : vector[axis] > 0 ? travel[axis][1] - position[axis] : position[axis] - travel[axis][0];
        if (left > 0.02) room[axis] = left;
    }
    const distance = Math.min(...Object.values(room));
    return Object.fromEntries(Object.keys(room).map((axis) => [axis, round(position[axis] + distance * vector[axis])]));
}

// Go To in up to two straight moves: Z rises before X and Y travel, and lowers after.
export function goToMoves(from, target) {
    const moves = [['x', 'y'], ['z']].map((axes) => {
        const moving = axes.filter((axis) => axis in target && round(target[axis]) !== round(from[axis]));
        return {
            target: Object.fromEntries(moving.map((axis) => [axis, round(target[axis])])),
            vector: Object.fromEntries(moving.map((axis) => [axis, target[axis] - from[axis]])),
        };
    });
    if (moves[1].vector.z > 0) moves.reverse();
    return moves.filter(({ vector }) => Object.keys(vector).length);
}

export const words = (move) => Object.entries(move).map(([axis, value]) => axis.toUpperCase() + value.toFixed(3)).join(' ');
