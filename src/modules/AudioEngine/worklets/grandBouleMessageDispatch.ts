/**
 * Grand Boule control dispatch: the parameter translation table and the
 * note/control messages both hosts hand to the engine.
 */

import type { GrandBouleInstance } from '../wasm/daw_dsp.js';
import type {
    GrandBouleDispatchMsg,
    GrandBouleFramedMsg,
    GrandBouleNoteMsg,
    GrandBoulePedalMsg,
} from './grandBouleMessageTypes';

/** Map camelCase param names from TypeScript to snake_case for Rust. */
export const PARAM_MAP: Record<string, string> = {
    masterGain: 'master_gain',
    soundboardSend: 'soundboard_send',
    sympatheticSend: 'sympathetic_send',
    lidPosition: 'lid_position',
    micPosition: 'mic_position',
    stretchAmount: 'stretch_amount',
    attackBite: 'attack_bite',
    velocityCurve: 'velocity_curve',
    hammerHardnessScale: 'hammer_hardness_scale',
    hammerMassScale: 'hammer_mass_scale',
    soundboardBrightness: 'soundboard_brightness',
    sympatheticLevel: 'sympathetic_level',
    bodyResonance: 'body_resonance',
    toneColor: 'tone_color',
};

function dispatchNote(instance: GrandBouleInstance, msg: GrandBouleNoteMsg, offset: number): boolean {
    switch (msg.type) {
        case 'previewNoteOn':
            return instance.push_preview_note_on(msg.strikeId, msg.midiNote, msg.velocity, offset);
        case 'previewNoteOff':
            return instance.push_preview_note_off(msg.strikeId, offset);
        case 'noteOn':
            return instance.push_note_on(msg.midiNote, msg.velocity, msg.channel ?? 0, offset);
        case 'noteExpression':
            // Grand Boule sounds bend only; pressure and slide are dropped
            // inside the engine rather than faked. Queued at the same offset as
            // the note it bends so it cannot overtake it.
            return instance.push_note_expression(
                msg.midiNote,
                msg.channel,
                msg.bendSemitones,
                msg.pressure,
                msg.slide,
                offset
            );
        case 'noteOff':
            // `msg.releaseVelocity` (normalized 0..1) is threaded to this engine
            // boundary from the live-MIDI Note Off. The current WASM ABI
            // (`push_note_off(midi_note, offset)`) does not yet consume it; it is
            // forwarded as part of the typed message so the release dynamic is no
            // longer dropped at the control boundary.
            // Without a channel every MIDI voice at the pitch is released — the
            // historical behaviour channel-unaware callers rely on.
            if (msg.channel === undefined) {
                return instance.push_note_off(msg.midiNote, offset);
            }
            return instance.push_note_off_on_channel(msg.midiNote, msg.channel, offset);
        default: {
            const exhaustive: never = msg;
            void exhaustive;
            return true;
        }
    }
}

/**
 * Apply one control message to the engine, `offset` samples into the block it
 * is about to render.
 *
 * Notes and pedals take the engine's offset-queued API, so a scheduled note or
 * pedal lands on its own sample rather than at the block boundary and in push
 * order with the notes around it; an offset of 0 is the "voice now" case both
 * hosts use for a message with no frame of its own. Everything else — params,
 * temperament, MIDI 2.0 notes, the panic — is block-rate and applies
 * immediately, which is what those controls mean.
 *
 * Answers `false` only when the engine's block event list refused a note or
 * pedal, so the caller can hold that message (and everything behind it) back
 * for the next block. Every other message returns `true`.
 *
 * The `default` arm is the whole point of centralising this: a new member of
 * `GrandBouleDispatchMsg` that nobody handles fails to compile here rather than
 * being ignored in whichever host was not updated. It is *not* unreachable at
 * runtime — the senders are not type-welded — so see the arm itself for why it
 * ignores rather than raises.
 */
export function dispatch(instance: GrandBouleInstance, msg: GrandBouleDispatchMsg, offset = 0): boolean {
    if (isNoteMsg(msg)) {
        return dispatchNote(instance, msg, offset);
    }
    switch (msg.type) {
        case 'param':
            // Block-rate: a parameter belongs to the whole block, and the engine
            // snaps or smooths it once per `process` call either way.
            instance.set_param(PARAM_MAP[msg.name] ?? msg.name, msg.value);
            break;
        case 'sustain':
            return instance.push_sustain(msg.position, offset);
        case 'unaCorda':
            return instance.push_una_corda(msg.engaged, offset);
        case 'sostenuto':
            return instance.push_sostenuto(msg.engaged, offset);
        case 'noteOnMidi2':
            instance.note_on_midi2(msg.midiNote, msg.velocity16bit, msg.pitchOffsetQ24);
            break;
        case 'temperament':
            instance.set_temperament(msg.index);
            break;
        case 'allNotesOff':
            instance.all_notes_off();
            break;
        case 'discardStoredPedals':
            // A queue operation (`receiveGrandBouleMessage` performs it); there
            // is nothing to tell the engine.
            break;
        default: {
            // Compile-time exhaustiveness, runtime tolerance — and the second
            // half is not a hedge.
            //
            // `never` fails the build for any member of `GrandBouleDispatchMsg`
            // nobody handled, which is the property worth having. But the weld
            // stops at the type: `GrandBouleNodeResult`'s `post` takes a
            // `Record<string, unknown>`, and `createWebAudioEngine` already
            // broadcasts `{type:'shutdown'}` to every device worklet, so an
            // unrecognised `type` can arrive here at runtime.
            //
            // Throwing on it was actively dangerous. The offline processor
            // catches whatever escapes its message handler, sets `_faulted`, and
            // then returns early from every remaining `process()`; its
            // `{type:'error'}` reply lands after `ready` has settled and is
            // dropped as 'late'. One stray message would silently produce the
            // exact silent export this transport exists to eliminate.
            const exhaustive: never = msg;
            void exhaustive;
            break;
        }
    }
    return true;
}

/** True for the messages that strike, release or bend a note. */
export function isNoteMsg(msg: GrandBouleDispatchMsg): msg is GrandBouleNoteMsg {
    return (
        msg.type === 'noteOn' ||
        msg.type === 'noteOff' ||
        msg.type === 'noteExpression' ||
        msg.type === 'previewNoteOn' ||
        msg.type === 'previewNoteOff'
    );
}

export function isPedalMsg(msg: GrandBouleDispatchMsg): msg is GrandBoulePedalMsg {
    return msg.type === 'sustain' || msg.type === 'unaCorda' || msg.type === 'sostenuto';
}

export function isFramedGrandBouleMsg(msg: GrandBouleDispatchMsg): msg is GrandBouleFramedMsg {
    return (
        isNoteMsg(msg) ||
        msg.type === 'param' ||
        msg.type === 'sustain' ||
        msg.type === 'unaCorda' ||
        msg.type === 'sostenuto'
    );
}
