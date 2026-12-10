import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { readNativeEngineMasterPeak } from '../../livePlayback/readNativeEngineMasterPeak';
import { type AudioEngine } from '../../../models/AudioEngineState';
import { getMasterPeakLevel } from '../getMasterPeakLevel';

const webPeak = { value: null as number | null };

const audioEngine = {
    getMasterPeakLevel: () => webPeak.value,
} satisfies Partial<AudioEngine>;

vi.mock('../../livePlayback/readNativeEngineMasterPeak', () => ({
    readNativeEngineMasterPeak: vi.fn((): number | null => null),
}));

describe('getMasterPeakLevel', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as AudioEngine);
        webPeak.value = 0.25;
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(null);
    });

    it('shows the louder carrier while both paths reach the device', () => {
        // The two carriers sum in the device, not in any node this app owns,
        // so the Out meter reports whichever side the peak came from.
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.75);

        expect(getMasterPeakLevel()).toBe(0.75);
    });

    it('keeps the web level when it is the louder of the two', () => {
        webPeak.value = 0.9;
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.75);

        expect(getMasterPeakLevel()).toBe(0.9);
    });

    it('reports the web level verbatim when no native session is audible', () => {
        expect(getMasterPeakLevel()).toBe(0.25);
    });

    it('reports the web level of null verbatim when no native session is audible', () => {
        // `null` is "nobody measured", and it has to survive: a meter that
        // turned it into 0 would claim a silent mix where there is no reading
        // at all.
        webPeak.value = null;

        expect(getMasterPeakLevel()).toBeNull();
    });

    it('reports the native level when Web Audio has no meter tap', () => {
        webPeak.value = null;
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.75);

        expect(getMasterPeakLevel()).toBe(0.75);
    });

    it('reports a measured native zero rather than nothing', () => {
        webPeak.value = null;
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0);

        expect(getMasterPeakLevel()).toBe(0);
    });
    it('shares the combined carrier reading for one frame and refreshes zero/null next frame', () => {
        webPeak.value = 0.25;
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(0.75);
        expect(getMasterPeakLevel(100)).toBe(0.75);
        webPeak.value = 0;
        vi.mocked(readNativeEngineMasterPeak).mockReturnValue(null);
        expect(getMasterPeakLevel(100)).toBe(0.75);
        expect(getMasterPeakLevel(101)).toBe(0);
        webPeak.value = null;
        expect(getMasterPeakLevel(102)).toBeNull();
        webPeak.value = 0.5;
        expect(getMasterPeakLevel(102)).toBeNull();
        expect(getMasterPeakLevel(103)).toBe(0.5);
    });

    it('keeps no-frame calls immediate even after a shared frame reading', () => {
        webPeak.value = 0.25;
        expect(getMasterPeakLevel(200)).toBe(0.25);
        webPeak.value = 0.75;
        expect(getMasterPeakLevel()).toBe(0.75);
        expect(getMasterPeakLevel(200)).toBe(0.25);
    });
});
