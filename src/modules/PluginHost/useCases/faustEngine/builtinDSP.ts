/**
 * Built-in Faust DSP definitions.
 *
 * Each call to registerFaustDSP registers a Faust source + parameter descriptors
 * that can be compiled to WASM AudioWorkletNodes on demand.
 */

import { registerBuiltinEffects } from './registerBuiltinEffects';
import { registerBuiltinInstruments } from './registerBuiltinInstruments';
import { registerFmSynth } from './registerFmSynth';
import { registerSupersawUnison } from './registerSupersawUnison';

export function registerBuiltinFaustDSP(): void {
    registerSupersawUnison();
    registerBuiltinEffects();
    registerFmSynth();
    registerBuiltinInstruments();
}
