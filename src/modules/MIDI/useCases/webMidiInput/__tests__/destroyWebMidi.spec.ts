import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { destroyWebMidi as repoTeardown } from '../../../repositories/webMidi/lifecycle/destroyWebMidi';
import { destroyWebMidi } from '../destroyWebMidi';
import { releaseNativeLiveNote } from '../releaseNativeLiveNote';

vi.mock('../../../repositories/webMidi/lifecycle/destroyWebMidi', () => ({
    destroyWebMidi: vi.fn(),
}));

// The use case reads `audioEngine` through `inject`; the barrel factory only
// supplies the token the injected fake replaces.
vi.mock('#/modules/AudioEngine/useCases', () => ({
    sendNativeLiveMidiControl: vi.fn(async () => true),
    sendNativeLiveMidiNote: vi.fn(async () => true),
    releaseNativeLiveHolds: vi.fn(async () => undefined),
    discardNativeLiveHoldReleases: vi.fn(async () => undefined),
    AudioEngineToken: {},
}));

type AudioEngine = ReturnType<(typeof import('#/modules/AudioEngine/useCases'))['readAudioEngine']>;
type TeardownEngine = Pick<AudioEngine, 'getTrackStrip'>;

const getTrackStrip = vi.fn();
const releaseNativeLiveHolds = vi.fn<(request: { channel?: number }) => Promise<void>>(async () => undefined);
const discardNativeLiveHoldReleases = vi.fn(async () => undefined);

describe('destroyWebMidi', () => {
    beforeEach(() => {
        vi.mocked(repoTeardown).mockReset();
        getTrackStrip.mockReset();
        releaseNativeLiveHolds.mockReset();
        releaseNativeLiveHolds.mockImplementation(async () => undefined);
        discardNativeLiveHoldReleases.mockClear();
        const engine: TeardownEngine = { getTrackStrip };
        injectDependencies(destroyWebMidi, {
            audioEngine: engine,
            releaseNativeLiveHolds,
            discardNativeLiveHoldReleases,
        });
    });

    it('releases every hold on every channel, then drops what the engine could not take', () => {
        const order: string[] = [];
        vi.mocked(repoTeardown).mockImplementation(() => {
            order.push('teardown');
        });
        releaseNativeLiveHolds.mockImplementation(async () => {
            order.push('release');
        });
        discardNativeLiveHoldReleases.mockImplementation(async () => {
            order.push('discard');
        });

        destroyWebMidi();

        expect(releaseNativeLiveHolds.mock.calls).toEqual([[{}]]);
        expect(discardNativeLiveHoldReleases).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['teardown', 'release', 'discard']);
    });

    it('still discards the owed releases when the release is refused', async () => {
        releaseNativeLiveHolds.mockRejectedValueOnce(new Error('bridge closed'));

        destroyWebMidi();
        await Promise.resolve();

        expect(discardNativeLiveHoldReleases).toHaveBeenCalledTimes(1);
    });

    it('should delegate to the Web MIDI lifecycle repository', () => {
        destroyWebMidi();

        expect(repoTeardown).toHaveBeenCalledTimes(1);
    });

    it('gives the repository a strip access routed through audioEngine', () => {
        destroyWebMidi();

        const input = vi.mocked(repoTeardown).mock.calls[0]?.[0] as {
            getTrackStrip: (trackId: string) => unknown;
        };

        const strip = { trackId: 'track-1' };
        getTrackStrip.mockReturnValue(strip);

        expect(input.getTrackStrip('track-1')).toBe(strip);
        expect(getTrackStrip).toHaveBeenCalledExactlyOnceWith('track-1');
    });

    it('gives the repository the module-owned native-note release', () => {
        destroyWebMidi();

        const input = vi.mocked(repoTeardown).mock.calls[0]?.[0] as {
            releaseNativeNote: typeof releaseNativeLiveNote;
        };

        expect(input.releaseNativeNote).toBe(releaseNativeLiveNote);
    });
});
