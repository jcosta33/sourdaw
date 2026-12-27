import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RestoreUnpinnedResult = {
    absent: string[];
    initiallyUncached: string[];
    restored: Map<string, AudioBuffer>;
    readFailed: boolean;
    superseded: boolean;
};

const storage = vi.hoisted(() => ({
    readFailed: false,
    superseded: false,
    transitionRevision: 0,
    lastIsCurrent: undefined as (() => boolean) | undefined,
    restoreUnpinnedImpl: undefined as
        ((ids: readonly string[], isCurrent?: () => boolean) => Promise<RestoreUnpinnedResult>) | undefined,
}));

vi.mock('../../stores/audioBufferCache', () => ({
    audioBufferCache: {
        has: () => false,
        readTransitionRevision: () => storage.transitionRevision,
        restoreUnpinned: (ids: readonly string[], isCurrent?: () => boolean) => {
            storage.lastIsCurrent = isCurrent;
            if (storage.restoreUnpinnedImpl) {
                return storage.restoreUnpinnedImpl(ids, isCurrent);
            }
            return Promise.resolve({
                absent: storage.readFailed || storage.superseded ? [] : ['lost-take'],
                initiallyUncached: ['lost-take'],
                restored: new Map(),
                readFailed: storage.readFailed,
                superseded: storage.superseded,
            });
        },
    },
}));

describe('prepareCachedAudioBuffersForReplay', () => {
    let isAudioBufferHeld: typeof import('../../stores/audioBufferResidencyHolds').isAudioBufferHeld;
    let setLiveAudioBufferReferenceReader: typeof import('../../stores/liveAudioBufferReferences').setLiveAudioBufferReferenceReader;
    let prepareCachedAudioBuffersForReplay: typeof import('../prepareCachedAudioBuffersForReplay').prepareCachedAudioBuffersForReplay;

    beforeEach(async () => {
        vi.resetModules();
        ({ isAudioBufferHeld } = await import('../../stores/audioBufferResidencyHolds'));
        ({ setLiveAudioBufferReferenceReader } = await import('../../stores/liveAudioBufferReferences'));
        ({ prepareCachedAudioBuffersForReplay } = await import('../prepareCachedAudioBuffersForReplay'));
    });

    afterEach(() => {
        storage.readFailed = false;
        storage.superseded = false;
        storage.transitionRevision = 0;
        storage.lastIsCurrent = undefined;
        storage.restoreUnpinnedImpl = undefined;
    });

    /**
     * The preparation holds every named buffer before it reads storage and hands
     * the release to its caller only with a ready result. Any other exit must
     * release the hold itself, or the buffer stays held for the rest of the
     * session: here the live reference reader is not registered, so reading it
     * after the restore throws (#8006).
     */
    it('releases its hold when it fails after reading storage', async () => {
        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).rejects.toThrow(
            'live audio buffer references are not registered'
        );

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });

    it('refuses a replay whose newly missing audio storage could not read, and releases its hold', async () => {
        storage.readFailed = true;
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).resolves.toEqual({
            status: 'refused',
            reason: 'the audio it restores could not be read from storage',
        });

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });

    it('refuses a replay superseded by a project transition and releases its hold', async () => {
        storage.superseded = true;
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).resolves.toEqual({
            status: 'refused',
            reason: 'the project changed before the audio finished loading',
        });

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });

    it('prefers the project-transition refusal when both readFailed and superseded are true', async () => {
        storage.readFailed = true;
        storage.superseded = true;
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['lost-take'])).resolves.toEqual({
            status: 'refused',
            reason: 'the project changed before the audio finished loading',
        });

        expect(isAudioBufferHeld('lost-take')).toBe(false);
    });

    it('refuses a replay when the storage transition revision advances while restoreUnpinned awaits, even with superseded false', async () => {
        storage.restoreUnpinnedImpl = () => {
            storage.transitionRevision += 1;
            return Promise.resolve({
                absent: [],
                initiallyUncached: [],
                restored: new Map(),
                readFailed: false,
                superseded: false,
            });
        };
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['cached-take'])).resolves.toEqual({
            status: 'refused',
            reason: 'the project changed before the audio finished loading',
        });

        expect(isAudioBufferHeld('cached-take')).toBe(false);
    });

    it('passes a combined isCurrent guard to restoreUnpinned', async () => {
        let current = true;
        setLiveAudioBufferReferenceReader(() => []);

        const preparation = await prepareCachedAudioBuffersForReplay(['lost-take'], {
            isCurrent: () => current,
        });
        expect(preparation.status).toBe('ready');
        if (preparation.status === 'ready') {
            preparation.release();
        }
        expect(typeof storage.lastIsCurrent).toBe('function');
        expect(storage.lastIsCurrent?.()).toBe(true);

        storage.transitionRevision += 1;
        expect(storage.lastIsCurrent?.()).toBe(false);

        storage.transitionRevision = 0;
        expect(storage.lastIsCurrent?.()).toBe(true);

        current = false;
        expect(storage.lastIsCurrent?.()).toBe(false);
    });

    it('refuses without calling restoreUnpinned when options.isCurrent is already false', async () => {
        const restoreSpy =
            vi.fn<(ids: readonly string[], isCurrent?: () => boolean) => Promise<RestoreUnpinnedResult>>();
        storage.restoreUnpinnedImpl = restoreSpy;
        setLiveAudioBufferReferenceReader(() => []);

        await expect(prepareCachedAudioBuffersForReplay(['cached-take'], { isCurrent: () => false })).resolves.toEqual({
            status: 'refused',
            reason: 'the project changed before the audio finished loading',
        });

        expect(restoreSpy).not.toHaveBeenCalled();
        expect(isAudioBufferHeld('cached-take')).toBe(false);
    });

    it('refuses and releases its hold when options.isCurrent flips false during restoreUnpinned', async () => {
        let current = true;
        let seenDuringRestore: boolean | undefined;
        storage.restoreUnpinnedImpl = (_ids, isCurrent) => {
            current = false;
            seenDuringRestore = isCurrent?.();
            return Promise.resolve({
                absent: [],
                initiallyUncached: [],
                restored: new Map(),
                readFailed: false,
                superseded: false,
            });
        };
        setLiveAudioBufferReferenceReader(() => []);

        await expect(
            prepareCachedAudioBuffersForReplay(['cached-take'], { isCurrent: () => current })
        ).resolves.toEqual({
            status: 'refused',
            reason: 'the project changed before the audio finished loading',
        });

        expect(seenDuringRestore).toBe(false);
        expect(isAudioBufferHeld('cached-take')).toBe(false);
    });
});
