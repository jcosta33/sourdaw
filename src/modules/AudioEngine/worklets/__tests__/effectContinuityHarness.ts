import { expect } from 'vitest';

type Effect = { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean };

function block(scale: number): Float32Array {
    return Float32Array.from({ length: 128 }, (_, index) => (scale * (index + 1)) / 128);
}

function render(effect: Effect, input: Float32Array[]): Float32Array[] {
    const output = [block(0), block(0)];
    expect(effect.process([input], [output])).toBe(true);
    return output;
}

export function expectMonoProcessing(effect: Effect, left: Float32Array, right: Float32Array): void {
    const mono = block(0.375);
    left.fill(-1);
    right.fill(-1);
    const output = render(effect, [mono]);
    expect(left).toEqual(mono);
    expect(right).toEqual(mono);
    expect(output).toEqual([mono, mono]);
    expect(render(effect, [mono, mono])).toEqual(output);
    const stereo = [mono, block(-0.75)];
    expect(render(effect, stereo)).toEqual(stereo);
    expect(left).toEqual(mono);
    expect(right).toEqual(block(-0.75));
    expect(render(effect, [])).toEqual([block(0), block(0)]);
}

export function expectFaultContinuity(effect: Effect, setTrap: (enabled: boolean) => void): void {
    setTrap(true);
    const first = [block(0.5), block(-0.25)];
    expect(render(effect, first)).toEqual(first);
    setTrap(false);
    const next = [block(-0.125), block(0.75)];
    expect(render(effect, next)).toEqual(next);
    const last = [block(0.125), block(-0.5)];
    expect(render(effect, last)).toEqual(last);
    expect(render(effect, [])).toEqual([block(0), block(0)]);
    expect(render(effect, [block(0.25)])).toEqual([block(0.25), block(0.25)]);
}
