import { describe, expect, it } from 'vitest';

import {
    formatCents,
    formatCutoff,
    formatPan,
    formatPercent,
    formatSeconds,
    formatSemitones,
    formatSpokenCutoff,
    formatSpokenSeconds,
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
});

describe('formatSpokenSeconds', () => {
    it.each([
        { seconds: 0, text: '0 ms' },
        { seconds: 0.03, text: '30 ms' },
        { seconds: 0.099, text: '99 ms' },
        { seconds: 0.1, text: '0.100 s' },
        { seconds: 0.15, text: '0.150 s' },
        { seconds: 0.304, text: '0.304 s' },
    ])('speaks $seconds s as $text', ({ seconds, text }) => {
        expect(formatSpokenSeconds(seconds)).toBe(text);
    });
});

describe('formatCutoff', () => {
    it.each([
        { hertz: 20, text: '20 Hz' },
        { hertz: 850, text: '850 Hz' },
        { hertz: 1000, text: '1.0 kHz' },
        { hertz: 9400, text: '9.4 kHz' },
    ])('prints $hertz Hz as $text', ({ hertz, text }) => {
        expect(formatCutoff(hertz)).toBe(text);
    });
});

describe('formatSpokenCutoff', () => {
    it.each([
        { hertz: 850, text: '850 Hz' },
        { hertz: 9400, text: '9400 Hz' },
        { hertz: 9410, text: '9410 Hz' },
    ])('speaks $hertz Hz as $text', ({ hertz, text }) => {
        expect(formatSpokenCutoff(hertz)).toBe(text);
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
});

describe('formatCents and formatPercent', () => {
    it('print detune to a tenth of a cent', () => {
        expect(formatCents(12)).toBe('12.0 ct');
    });

    it('print a share of one as a whole percentage', () => {
        expect(formatPercent(0.4)).toBe('40%');
        expect(formatPercent(1)).toBe('100%');
    });
});
