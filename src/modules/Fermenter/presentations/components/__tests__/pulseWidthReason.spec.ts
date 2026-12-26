import { describe, expect, it } from 'vitest';

import { pulseWidthReason } from '../pulseWidthReason';

const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";
const UNISON = 'No effect while Unison has more than one voice.';

describe('pulseWidthReason', () => {
    it('gives none for the Analog square with one voice', () => {
        expect(pulseWidthReason({ engine: 1, waveform: 2, voices: 1 })).toBeNull();
    });

    it('counts voices as the engine does', () => {
        expect(pulseWidthReason({ engine: 1, waveform: 2, voices: 1.9 })).toBeNull();
        expect(pulseWidthReason({ engine: 1, waveform: 2, voices: 2 })).toBe(UNISON);
    });

    it.each([0, 2, 3, 4, 5, 6])('names the square wave on engine %s, whatever the voices', (engine) => {
        expect(pulseWidthReason({ engine, waveform: 2, voices: 1 })).toBe(NOT_SQUARE);
        expect(pulseWidthReason({ engine, waveform: 2, voices: 6 })).toBe(NOT_SQUARE);
    });

    it.each([0, 1, 3])('names the square wave for waveform %s on the Analog engine', (waveform) => {
        expect(pulseWidthReason({ engine: 1, waveform, voices: 1 })).toBe(NOT_SQUARE);
        expect(pulseWidthReason({ engine: 1, waveform, voices: 6 })).toBe(NOT_SQUARE);
    });
});
