import { effectiveUnisonVoices } from '../../models/FermenterUnisonVoices';

const ANALOG_ENGINE = 1;
const SQUARE_WAVEFORM = 2;

type PulseWidthContext = {
    engine: number;
    waveform: number;
    voices: number;
};

/** Why Width has no effect on the sound now, or null while it has one. */
export function pulseWidthReason({ engine, waveform, voices }: PulseWidthContext): string | null {
    if (engine !== ANALOG_ENGINE || waveform !== SQUARE_WAVEFORM) {
        return "Only the Analog engine's square wave uses Width.";
    }
    // More than one voice is played from the wavetable bank, which has no pulse width.
    if (effectiveUnisonVoices(voices) > 1) {
        return 'No effect while Unison has more than one voice.';
    }
    return null;
}
