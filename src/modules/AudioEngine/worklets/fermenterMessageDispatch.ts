import {
    camelToSnake,
    type FermenterControlMsg,
    type FermenterQueued,
} from './fermenterProcessorMessages';

import type { FermenterInstance } from '../wasm/daw_dsp.js';

export type FermenterMessageDispatchHost = {
    _instance: FermenterInstance | null;
    _queue: FermenterQueued[];
    _nextQueueSequence: number;
};

function dispatchNoteOff(inst: FermenterInstance, msg: Extract<FermenterControlMsg, { type: 'noteOff' }>): void {
    // Without a channel every voice at the pitch is released —
    // the historical behaviour channel-unaware callers rely on.
    if (msg.channel === undefined) {
        inst.note_off(msg.note);
        return;
    }
    inst.note_off_on_channel(msg.note, msg.channel);
}

function dispatchAllNotesOff(host: FermenterMessageDispatchHost, inst: FermenterInstance): void {
    // Release every held voice in one message instead of the main thread
    // fanning out 128 structured-clone note-off postMessages per device on
    // transport stop. Drop any not-yet-dispatched scheduled notes first so a
    // queued future noteOn cannot retrigger after the release. The 0..127
    // release loop runs on the audio thread but allocates nothing and is bounded.
    host._queue.length = 0;
    host._nextQueueSequence = 0;
    for (let note = 0; note < 128; note++) {
        inst.note_off(note);
    }
}

function dispatchPatch(inst: FermenterInstance, patch: Record<string, number | number[]>): void {
    for (const [key, value] of Object.entries(patch)) {
        if (typeof value === 'number') {
            inst.set_param(camelToSnake(key), value);
            continue;
        }
        if (key !== 'macros' || !Array.isArray(value)) {
            continue;
        }
        for (let index = 0; index < value.length; index++) {
            inst.set_param(`macro${index}`, value[index] ?? 0);
        }
    }
}

export function dispatchFermenterMessage(
    host: FermenterMessageDispatchHost,
    msg: FermenterControlMsg | FermenterQueued
): void {
    const inst = host._instance;
    if (!inst) {
        return;
    }
    switch (msg.type) {
        case 'noteOn':
            inst.note_on_with_channel(msg.note, msg.velocity, msg.channel ?? 0);
            return;
        case 'noteOff':
            dispatchNoteOff(inst, msg);
            return;
        case 'noteExpression':
            // MPE per-note expression. Scheduled expression
            // carries the note's own start frame and is enqueued behind the
            // noteOn at that frame, so the voice exists before it is bent.
            inst.note_expression(msg.note, msg.channel, msg.bendSemitones, msg.pressure, msg.slide);
            return;
        case 'allNotesOff':
            dispatchAllNotesOff(host, inst);
            return;
        case 'param':
            inst.set_param(camelToSnake(msg.name), msg.value);
            return;
        case 'paramAutomation':
            return;
        case 'patch':
            dispatchPatch(inst, msg.patch);
            return;
    }
}
