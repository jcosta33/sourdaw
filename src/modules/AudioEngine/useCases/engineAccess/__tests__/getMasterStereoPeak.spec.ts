import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { readNativeEngineMasterPeak } from '../../livePlayback/readNativeEngineMasterPeak';
import { getMasterPeakLevel } from '../getMasterPeakLevel';
import { getMasterStereoPeak } from '../getMasterStereoPeak';

type Sides = { left: number; right: number };

/** The web meter's one number, what each side of its display tap holds, and a sample ahead of both. */
const web: { peak: number | null; left: number; right: number; stray: number } = {
    peak: 0,
    left: 0,
    right: 0,
    stray: 0,
};

/** What each side of the tap on the native analysis bus holds. */
const native: Sides = { left: 0, right: 0 };

/** A negative sample, so a reading that forgets the magnitude comes out as zero. */
const analyserHolding = (read: () => number) => {
    const analyser = createMockAudioNode('analyser');
    analyser.getFloatTimeDomainData.mockImplementation((samples: Float32Array) => {
        samples.fill(0);
        samples[0] = web.stray;
        samples[1] = -read();
    });
    return analyser;
};

/** A context whose next two analysers are one display tap's left and right. */
const tapContext = (sides: Sides) => {
    const context = createMockAudioContext();
    context.createAnalyser
        .mockImplementationOnce(() => analyserHolding(() => sides.left))
        .mockImplementationOnce(() => analyserHolding(() => sides.right));
    return context;
};

const createEngineDouble = () => ({
    getMasterPeakLevel: () => web.peak,
    context: tapContext(web),
    masterAnalyser: createMockAudioNode('analyser'),
    // The shared analysers hold a loud right side throughout, which the meter must not take for its own.
    masterAnalyserLeft: analyserHolding(() => 0),
    masterAnalyserRight: analyserHolding(() => 1),
});

const createComposite = () => ({ context: tapContext(native), analysisBus: createMockAudioNode('gain') });

/** The native display composite, while there is one, and whether PCM has lately reached it. */
const feed = vi.hoisted(() => ({ composite: null as unknown, pcmRecent: false }));

vi.mock('../nativeMasterDisplayFeed', () => ({
    getNativeMasterDisplayAnalysers: () => feed.composite,
}));

vi.mock('../hasRecentNativeMasterPcm', () => ({
    hasRecentNativeMasterPcm: () => feed.pcmRecent,
}));

vi.mock('../../livePlayback/readNativeEngineMasterPeak', () => ({
    readNativeEngineMasterPeak: vi.fn((): number | null => null),
}));

describe('getMasterStereoPeak', () => {
    let audioEngine: ReturnType<typeof createEngineDouble>;

    beforeEach(() => {
        Object.assign(web, { peak: 0.5, left: 0.5, right: 0, stray: 0 });
        Object.assign(native, { left: 0, right: 0 });
        audioEngine = createEngineDouble();
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(null);
        feed.composite = null;
        feed.pcmRecent = false;
    });

    it('reads a signal on one side on that side only', () => {
        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0 });

        Object.assign(web, { left: 0, right: 0.25 });

        expect(getMasterStereoPeak()).toEqual({ left: 0, right: 0.5 });
    });

    it('takes the balance from one tap of its own on the master analyser', () => {
        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0 });
        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0 });
        expect(audioEngine.masterAnalyser.connectedTo).toHaveLength(1);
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

    it('passes over a NaN sample in the tap', () => {
        web.stray = Number.NaN;

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0 });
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

    it('takes the balance from the analysis bus while the analysers hear the native output', () => {
        const composite = createComposite();
        Object.assign(web, { peak: 0.125, left: 0, right: 0 });
        Object.assign(native, { left: 0.5, right: 0.125 });
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.5);
        feed.composite = composite;
        feed.pcmRecent = true;

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0.125 });
        expect(composite.analysisBus.connectedTo).toHaveLength(1);
        expect(audioEngine.masterAnalyser.connectedTo).toHaveLength(0);
    });

    it('keeps the native number under both sides until native PCM has reached the analysers', () => {
        Object.assign(web, { peak: 0.125 });
        Object.assign(native, { left: 0.125, right: 0 });
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.5);
        feed.composite = createComposite();

        expect(getMasterStereoPeak()).toEqual({ left: 0.5, right: 0.5 });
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

    it('takes the level another reader of the same frame already measured', () => {
        expect(getMasterPeakLevel(200)).toBe(0.5);
        web.peak = 1;

        expect(getMasterStereoPeak(200)).toEqual({ left: 0.5, right: 0 });
    });
});
