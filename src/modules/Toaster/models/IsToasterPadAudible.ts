import { type PadState } from './ToasterKit';

/**
 * Whether a new hit on the pad sounds. The engine decides this at note-on
 * (`note_on` in `crates/daw-dsp/src/toaster/engine.rs`): mute wins, then any
 * soloed pad silences every pad that is not soloed.
 */
export function isToasterPadAudible(pads: readonly PadState[], index: number): boolean {
    const pad = pads[index];
    if (!pad || pad.muted) {
        return false;
    }
    return pad.soloed || !pads.some((other) => other.soloed);
}
