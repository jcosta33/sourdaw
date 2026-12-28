import { describe, expect, it } from 'vitest';

import { isProcessorScalarValue } from '../ProcessorScalarControls';

describe('worker scalar domains', () => {
    it.each([
        ['arpeggiator', 'octave_range'],
        ['arpeggiator', 'fixed_velocity'],
        ['scale', 'transpose'],
        ['harmonizer', 'voice0_degrees'],
        ['harmonizer', 'voice1_degrees'],
        ['repeater', 'repeat_count'],
        ['repeater', 'pitch_step'],
        ['velocity', 'fixed_vel'],
        ['filter', 'note_min'],
        ['filter', 'note_max'],
        ['filter', 'vel_min'],
        ['filter', 'vel_max'],
        ['transposer', 'semitones'],
        ['transposer', 'octaves'],
        ['transposer', 'random_range'],
        ['ccGenerator', 'cc_number'],
        ['ccGenerator', 'min'],
        ['ccGenerator', 'max'],
        ['euclidean', 'hits'],
        ['euclidean', 'steps'],
        ['euclidean', 'rotation'],
        ['euclidean', 'note'],
        ['euclidean', 'velocity'],
        ['markov', 'velocity'],
    ])('rejects a fractional worker-rounded value for %s.%s', (type, id) => {
        expect(isProcessorScalarValue(type, id, 1.25)).toBe(false);
        expect(isProcessorScalarValue(type, id, 1)).toBe(true);
    });

    it('keeps continuously applied values legal regardless of panel gesture step', () => {
        expect(isProcessorScalarValue('chord', 'strum_ms', 1.25)).toBe(true);
        expect(isProcessorScalarValue('euclidean', 'rate_denom', 1.25)).toBe(true);
    });
});
