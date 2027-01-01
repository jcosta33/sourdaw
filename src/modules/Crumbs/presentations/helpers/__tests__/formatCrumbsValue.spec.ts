import { describe, expect, it } from 'vitest';

import {
    formatCents,
    formatCutoff,
    formatPan,
    formatPercent,
    formatResonance,
    formatSeconds,
    formatSemitones,
} from '../formatCrumbsValue';

describe('formatSemitones', () => {
    it.each([
        { semitones: -2, text: '−2.0 st' },
        { semitones: 0, text: '0.0 st' },
        { semitones: 2, text: '+2.0 st' },
        { semitones: -1.4210854715202004e-14, text: '0.0 st' },
        { semitones: -24, text: '−24.0 st' },
    ])('prints $semitones as $text', ({ semitones, text }) => {
        expect(formatSemitones(semitones)).toBe(text);
    });

    it('expands fine steps when fineDecimals allows them and keeps negative zero unsigned', () => {
        expect(formatSemitones(0.01, 2)).toBe('+0.01 st');
        expect(formatSemitones(-0.01, 2)).toBe('−0.01 st');
        expect(formatSemitones(-0.001, 2)).toBe('0.0 st');
        expect(formatSemitones(2, 2)).toBe('+2.0 st');
    });
});

describe('formatSeconds', () => {
    it.each([
        { seconds: 0, text: '0 ms' },
        { seconds: 0.001, text: '1 ms' },
        { seconds: 0.03, text: '30 ms' },
        { seconds: 0.099, text: '99 ms' },
        { seconds: 0.1, text: '0.10 s' },
        { seconds: 0.15, text: '0.15 s' },
        { seconds: 10, text: '10.00 s' },
    ])('prints $seconds s as $text', ({ seconds, text }) => {
        expect(formatSeconds(seconds)).toBe(text);
    });

    it.each([
        { seconds: 0, text: '0 ms' },
        { seconds: 0.03, text: '30 ms' },
        { seconds: 0.0301, text: '30.1 ms' },
        { seconds: 0.0999, text: '99.9 ms' },
        { seconds: 0.1, text: '0.10 s' },
        { seconds: 0.15, text: '0.15 s' },
        { seconds: 0.304, text: '0.304 s' },
        { seconds: 0.3001, text: '0.3001 s' },
    ])('shows fine precision for $seconds s as $text', ({ seconds, text }) => {
        expect(formatSeconds(seconds, 4)).toBe(text);
    });
});

describe('formatCutoff', () => {
    it.each([
        { hertz: 20, text: '20 Hz' },
        { hertz: 850, text: '850 Hz' },
        { hertz: 999.6, text: '1.0 kHz' },
        { hertz: 1000, text: '1.0 kHz' },
        { hertz: 8000, text: '8.0 kHz' },
        { hertz: 8001, text: '8001 Hz' },
        { hertz: 9400, text: '9.4 kHz' },
        { hertz: 9410, text: '9410 Hz' },
        { hertz: 12500, text: '12.5 kHz' },
        { hertz: 12501, text: '12501 Hz' },
    ])('prints $hertz Hz as $text', ({ hertz, text }) => {
        expect(formatCutoff(hertz)).toBe(text);
    });
});

describe('formatPan', () => {
    it.each([
        { pan: 0, text: 'C' },
        { pan: -0.001, text: 'C' },
        { pan: -0.12, text: 'L12' },
        { pan: 0.12, text: 'R12' },
        { pan: 1, text: 'R100' },
    ])('prints $pan as $text', ({ pan, text }) => {
        expect(formatPan(pan)).toBe(text);
    });

    it('shows fine tenth-percent pan offsets when fineDecimals allows them', () => {
        expect(formatPan(0, 3)).toBe('C');
        expect(formatPan(-0.001, 3)).toBe('L0.1');
        expect(formatPan(0.001, 3)).toBe('R0.1');
        expect(formatPan(-0.12, 3)).toBe('L12');
    });
});

describe('formatCents, formatPercent, and formatResonance', () => {
    it('print detune to a tenth of a cent and expand fine steps', () => {
        expect(formatCents(12)).toBe('12.0 ct');
        expect(formatCents(3.05, 2)).toBe('3.05 ct');
    });

    it('print a share of one as a whole percentage and expand fine steps', () => {
        expect(formatPercent(0.4)).toBe('40%');
        expect(formatPercent(1)).toBe('100%');
        expect(formatPercent(0.401, 3)).toBe('40.1%');
    });

    it('print resonance to a tenth and expand fine steps', () => {
        expect(formatResonance(1.4)).toBe('1.4');
        expect(formatResonance(1.01, 2)).toBe('1.01');
    });
});
