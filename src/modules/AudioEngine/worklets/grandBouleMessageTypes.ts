/**
 * Grand Boule control message shapes, unions and creation types shared by the
 * live Worker and the offline AudioWorklet.
 */

import type { GrandBouleInstance } from '../wasm/daw_dsp.js';

export type GrandBoulePreviewNoteOnMsg = {
    type: 'previewNoteOn';
    strikeId: number;
    midiNote: number;
    velocity: number;
    sampleFrame?: number;
};
export type GrandBoulePreviewNoteOffMsg = { type: 'previewNoteOff'; strikeId: number; sampleFrame?: number };

export type GrandBouleNoteOnMsg = {
    type: 'noteOn';
    midiNote: number;
    velocity: number;
    sampleFrame?: number;
    channel?: number;
};

export type GrandBouleNoteOffMsg = {
    type: 'noteOff';
    midiNote: number;
    sampleFrame?: number;
    releaseVelocity?: number;
    channel?: number;
};

export type GrandBouleNoteExpressionMsg = {
    type: 'noteExpression';
    midiNote: number;
    channel: number;
    bendSemitones: number;
    pressure: number;
    slide: number;
    sampleFrame?: number;
};

export type GrandBouleParamMsg = { type: 'param'; name: string; value: number; sampleFrame?: number };

/**
 * `stored` marks a pedal move that transport playback of stored clip controllers
 * posted, as against one a performer played: only the stored ones can be dropped
 * by `discardStoredPedals`, and a stored move with no frame does not supersede
 * queued moves of its pedal (see `receiveGrandBouleMessage`).
 */
export type GrandBouleSustainMsg = { type: 'sustain'; position: number; sampleFrame?: number; stored?: boolean };

export type GrandBouleUnaCordaMsg = { type: 'unaCorda'; engaged: boolean; sampleFrame?: number; stored?: boolean };

export type GrandBouleSostenutoMsg = { type: 'sostenuto'; engaged: boolean; sampleFrame?: number; stored?: boolean };

export type GrandBoulePedalMsg = GrandBouleSustainMsg | GrandBouleUnaCordaMsg | GrandBouleSostenutoMsg;

export type GrandBouleNoteMsg =
    | GrandBoulePreviewNoteOnMsg
    | GrandBoulePreviewNoteOffMsg
    | GrandBouleNoteOnMsg
    | GrandBouleNoteOffMsg
    | GrandBouleNoteExpressionMsg;

/** Messages that address a moment in time rather than only the device. */
export type GrandBouleFramedMsg =
    GrandBouleNoteMsg | GrandBouleParamMsg | GrandBouleSustainMsg | GrandBouleUnaCordaMsg | GrandBouleSostenutoMsg;

/** A framed message that actually carries a usable frame, so it can be queued. */
export type GrandBouleQueuedMsg = GrandBouleFramedMsg & { sampleFrame: number };

export type GrandBouleDispatchMsg =
    | GrandBoulePreviewNoteOnMsg
    | GrandBoulePreviewNoteOffMsg
    | GrandBouleNoteOnMsg
    | GrandBouleNoteOffMsg
    | GrandBouleNoteExpressionMsg
    | GrandBouleParamMsg
    | GrandBouleSustainMsg
    | GrandBouleUnaCordaMsg
    | GrandBouleSostenutoMsg
    | { type: 'noteOnMidi2'; midiNote: number; velocity16bit: number; pitchOffsetQ24: number }
    | { type: 'temperament'; index: number }
    | { type: 'allNotesOff' }
    /** Drop every queued pedal move stored playback posted; moves a performer played stay. */
    | { type: 'discardStoredPedals' };

export type CreateGrandBouleInstanceInput = {
    /** The compiled `daw-dsp` module, shared by the node factory across hosts. */
    wasmModule: WebAssembly.Module;
    /** The host clock's rate: the worker is told it, a worklet reads `sampleRate`. */
    sampleRate: number;
};

export type CreateGrandBouleInstanceOutput = {
    instance: GrandBouleInstance;
    /**
     * The engine's linear memory. Read `memory.buffer` fresh every block — a
     * Rust-side allocation grows it and detaches the previous `ArrayBuffer`.
     */
    memory: WebAssembly.Memory;
};
