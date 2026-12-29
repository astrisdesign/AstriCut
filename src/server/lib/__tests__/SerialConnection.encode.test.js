import { encode } from '../SerialConnection';

test('realtime commands go out as one byte, text as UTF-8', () => {
    expect([...encode('\x85')]).toEqual([0x85]);
    expect([...encode('\x90')]).toEqual([0x90]);
    expect([...encode('?')]).toEqual([0x3f]);
    expect([...encode('G0 X1\n')]).toEqual([...Buffer.from('G0 X1\n')]);
    expect([...encode('(5°)\n')]).toEqual([...Buffer.from('(5°)\n', 'utf8')]);
});
