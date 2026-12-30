import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { readNativeEngineMasterPeak } from '../../livePlayback/readNativeEngineMasterPeak';
import { getMasterStereoPeak } from '../getMasterStereoPeak';

/** What each tap holds: the web meter's one number, and the latest samples of each side. */
const web = { peak: 0 as number | null, left: 0, right: 0 };

const analyserHolding = (read: () => number) => ({
    fftSize: 4,
    // A negative sample, so a reading that forgets the magnitude comes out as zero.
    getFloatTimeDomainData: (samples: Float32Array) => samples.set([0, -read(), 0, 0]),
});

const audioEngine = {
    getMasterPeakLevel: () => web.peak,
    masterAnalyserLeft: analyserHolding(() => web.left),
    masterAnalyserRight: analyserHolding(() => web.right),
};

/** The analysers that also hear the native output, while there are any. */
const feed = vi.hoisted(() => ({ composite: null as { left: unknown; right: unknown } | null }));

vi.mock('../nativeMasterDisplayFeed', () => ({
    getNativeMasterDisplayAnalysers: () => feed.composite,
}));

vi.mock('../../livePlayback/readNativeEngineMasterPeak', () => ({
    readNativeEngineMasterPeak: vi.fn((): number | null => null),
}));

describe('getMasterStereoPeak', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        Object.assign(web, { peak: 0.5, left: 0.5, right: 0 });
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(null);
        feed.composite = null;
    });

    it('reads a signal on one side on that side only', () => {
        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0 });

        Object.assign(web, { left: 0, right: 0.25 });

        expect(getMasterStereoPeak()).toEqual({ left: 0, right: 0.5 });
    });

    it('takes the level from the measured peak and only the balance from the analysers', () => {
        Object.assign(web, { peak: 1, left: 0.25, right: 0.125 });

        expect(getMasterStereoPeak()).toEqual({ left: 1, right: 0.5 });
    });

    it('reads the measured peak on both sides when the analysers missed it', () => {
        Object.assign(web, { left: 0, right: 0 });

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0.5 });
    });

    it('keeps a measured zero at zero whatever the analysers still hold', () => {
        Object.assign(web, { peak: 0, left: 0.5, right: 0.25 });

        expect(getMasterStereoPeak()).toEqual({ left: 0, right: 0 });
    });

    it.each([
        { left: 0.5, right: 0, expected: { left: Infinity, right: 0 } },
        { left: 0, right: 0, expected: { left: Infinity, right: Infinity } },
        { left: Infinity, right: 0.5, expected: { left: Infinity, right: 0 } },
    ])('reads no NaN from an infinite peak with sides $left and $right', ({ left, right, expected }) => {
        Object.assign(web, { peak: Infinity, left, right });

        expect(getMasterStereoPeak()).toEqual(expected);
    });

    it('shows at least an unheard native number on both sides', () => {
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.25);

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0.25 });
    });

    it('shows a louder unheard native level on both sides', () => {
        Object.assign(web, { peak: 0.125, left: 0.125, right: 0 });
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.5);

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0.5 });
    });

    it('keeps the balance while the analysers hear the native output', () => {
        Object.assign(web, { peak: 0.125, left: 0, right: 0 });
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.5);
        feed.composite = { left: analyserHolding(() => 0.5), right: analyserHolding(() => 0.125) };

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0.125 });
    });

    it('is null when nothing measured the output, whatever the analysers hold', () => {
        web.peak = null;

        expect(getMasterStereoPeak()).toBeNull();
    });

    it('gives both readers of one frame the same reading', () => {
        expect(getMasterStereoPeak(100)).toEqual({ left: 0.5, right: 0 });
        web.right = 1;

        expect(getMasterStereoPeak(100)).toEqual({ left: 0.5, right: 0 });
        expect(getMasterStereoPeak(101)).toEqual({ left: 0.25, right: 0.5 });
    });
});
