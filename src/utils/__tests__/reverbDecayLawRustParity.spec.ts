import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    DECAY_DEFAULT,
    DECAY_MAX,
    MAX_IR_STRETCH,
    MAX_RT60_SECONDS,
    MIN_IR_STRETCH,
    MIN_RT60_SECONDS,
} from '../reverbDecayLaw';

/**
 * The TypeScript and Rust implementations of the reverb decay law must agree.
 * Pinning only each side's own hand-copied literals lets a constant change on
 * one side and that side's expectations update together, leaving both suites
 * green while the readout and the engine silently disagree.
 *
 * This reads the Rust source and asserts the shared constants match. It is
 * deliberately source-level rather than behavioural: the compiled wasm is a
 * committed artifact that can lag the crate, so comparing against it would pin
 * the wrong thing.
 */
describe('reverbDecayLaw parity with the Rust decay_curve', () => {
    // Vitest runs with the repository root as its working directory.
    const rustSource = readFileSync(resolve(process.cwd(), 'crates/proof-chamber/src/decay_curve.rs'), 'utf8');

    function rustConstant(name: string): number {
        const match = new RegExp(`pub const ${name}: f32 = ([0-9.]+);`).exec(rustSource);
        const literal = match?.[1];
        if (literal === undefined) {
            throw new Error(`${name} not found in decay_curve.rs — the Rust contract moved or was renamed`);
        }
        return Number.parseFloat(literal);
    }

    it.each([
        ['DECAY_DEFAULT', DECAY_DEFAULT],
        ['DECAY_MAX', DECAY_MAX],
        ['MIN_RT60_SECONDS', MIN_RT60_SECONDS],
        ['MAX_RT60_SECONDS', MAX_RT60_SECONDS],
        ['MIN_IR_STRETCH', MIN_IR_STRETCH],
        ['MAX_IR_STRETCH', MAX_IR_STRETCH],
    ])('%s matches the Rust constant', (name, tsValue) => {
        expect(rustConstant(name)).toBe(tsValue);
    });

    it('mirrors the exponential form, not just the endpoints', () => {
        // Both sides must be `min * (max/min)^x`. A linear or inverted Rust law
        // would keep every constant above identical while diverging in shape.
        expect(rustSource).toContain('min * (max / min).powf(normalised)');
        expect(rustSource).toContain('decay.clamp(0.0, 1.0)');
    });
});
