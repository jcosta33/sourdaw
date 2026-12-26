import { describe, expect, it } from 'vitest';

import { keepsPerformance } from '../keepsPerformance';

describe('whether a batch keeps the performance', () => {
    it.each([
        ['a compressor insert and its parameters', ['addDevice', 'setDeviceParameter', 'setDeviceParameter']],
        ['a new send', ['addSend']],
        ['a fader move', ['setTrackGain']],
        ['an automation write', ['automateTrackGainRange']],
    ])('holds for %s', (_label, operations) => {
        expect(keepsPerformance(operations)).toBe(true);
    });

    it.each([
        ['a clip move', ['moveClip']],
        ['a clip removal', ['removeClip']],
        ['a note edit', ['editMidiNotes']],
        ['a tempo change', ['setTempo']],
        ['a clip mute', ['muteClip']],
        ['an arpeggiator added to a Yeast rack', ['addYeastProcessor']],
        ['an operation with no declared effect', ['warpTheTape']],
        ['an insert beside a clip move', ['addDevice', 'moveClip']],
    ])('does not hold for %s', (_label, operations) => {
        expect(keepsPerformance(operations)).toBe(false);
    });
});
