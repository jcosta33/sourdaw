import { describe, it, expect, vi, beforeEach } from 'vitest';

import { FREEZE_BAKE_VERSION } from '#/utils/frozenBufferTail';

import { type Track } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { digestFreezePrintInput } from '../digestFreezePrintInput';
import { initStalenessDetection } from '../initStalenessDetection';

vi.mock('../../../repositories/track/updateTrack', () => ({
    updateTrack: vi.fn(),
}));

vi.mock('../digestFreezePrintInput', () => ({
    digestFreezePrintInput: vi.fn().mockReturnValue('mock-hash'),
}));

/**
 * Render settings a buffer baked under the *current* freeze rules carries.
 *
 * These fixtures need it: a frozen track whose `bakeVersion` is older is stale
 * on that ground alone, so without it every case below would take the version
 * branch and none would reach the content-hash logic they exist to test.
 */
const CURRENT_RENDER_SETTINGS = {
    sampleRate: 44_100,
    bitDepth: 32,
    channelCount: 2,
    tailLengthSeconds: 0,
    bakeVersion: FREEZE_BAKE_VERSION,
};

describe('initStalenessDetection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('returns an unsubscribe function', () => {
        const unsub = initStalenessDetection();
        expect(typeof unsub).toBe('function');
        unsub();
    });

    it('does nothing if no tracks are frozen', async () => {
        const unsub = initStalenessDetection();
        trackStore.set({
            tracks: [{ id: 't1', sends: [], midiFx: [], freezeState: { status: 'unfrozen' }, clips: [] } as any],
            selectedTrackId: null,
        });

        // allow microtasks to flush
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('marks a buffer baked under older freeze rules stale without consulting its content', async () => {
        // A buffer written before the current rules was cut short by a tail no
        // declaration sized, and carries this track's fader and pan printed into
        // it. Its content is unchanged and its hash still matches, so the
        // content path would call it fresh — and it is not recoverable by any
        // later fix, only by rendering again.
        const legacyFrozenTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: { ...CURRENT_RENDER_SETTINGS, bakeVersion: undefined },
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [legacyFrozenTrack as any], selectedTrackId: null });

        const unsub = initStalenessDetection();
        trackStore.set({ tracks: [{ ...legacyFrozenTrack } as any], selectedTrackId: null });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected the legacy buffer to be marked stale');
        }
        expect(call[0]).toBe('t1');
        expect(call[1](legacyFrozenTrack as any).freezeState.status).toBe('stale');
        unsub();
    });

    it('marks a buffer baked before its compensation window was printed stale (#7387)', async () => {
        // Version 2 froze up to the region end only, so content the track's latency
        // compensation pushed into the last window was never printed.
        const shortFrozenTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: { ...CURRENT_RENDER_SETTINGS, bakeVersion: 2 },
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [shortFrozenTrack as any], selectedTrackId: null });

        const unsub = initStalenessDetection();
        trackStore.set({ tracks: [{ ...shortFrozenTrack, clips: [] } as any], selectedTrackId: null });

        await vi.waitFor(() => expect(updateTrack).toHaveBeenCalledWith('t1', expect.any(Function)));
        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected the version 2 buffer to be marked stale');
        }
        expect(call[1](shortFrozenTrack as any).freezeState.status).toBe('stale');
        unsub();
    });

    it('leaves a buffer baked under the current freeze rules alone', async () => {
        const currentFrozenTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: CURRENT_RENDER_SETTINGS,
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [currentFrozenTrack as any], selectedTrackId: null });

        const unsub = initStalenessDetection();
        trackStore.set({ tracks: [{ ...currentFrozenTrack } as any], selectedTrackId: null });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('marks a legacy buffer stale on the load projection, where the track has no predecessor', async () => {
        // Project open is exactly this shape: detection starts against an empty
        // store and the document then projects in, so *every* track is new. The
        // version check needs nothing from a predecessor, and if it sits behind
        // the `!prevTrack` guard it is skipped here — the user presses play and
        // hears the legacy buffer with fader and pan applied twice, until some
        // later unrelated store write happens to mark it.
        const unsub = initStalenessDetection();

        const legacyFrozenTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: { ...CURRENT_RENDER_SETTINGS, bakeVersion: undefined },
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [legacyFrozenTrack as any], selectedTrackId: null });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected the legacy buffer to be marked stale on the load projection');
        }
        expect(call[0]).toBe('t1');
        expect(call[1](legacyFrozenTrack as any).freezeState.status).toBe('stale');
        unsub();
    });

    it('marks a take frozen before the MIDI FX chain printed stale on the first pass', async () => {
        // Version 2 played the notes without the chain. The track's content hash
        // is unchanged, so only the bake version can mark the take stale.
        const unsub = initStalenessDetection();

        const preMidiFxTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: { ...CURRENT_RENDER_SETTINGS, bakeVersion: 2 },
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [preMidiFxTrack as any], selectedTrackId: null });
        await vi.waitFor(() => expect(updateTrack).toHaveBeenCalledTimes(1));

        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected the version 2 take to be marked stale');
        }
        expect(call[0]).toBe('t1');
        expect(call[1](preMidiFxTrack as any).freezeState.status).toBe('stale');
        unsub();
    });

    it('marks a track frozen under bakeVersion 3 with a send stale on the first pass without consulting its content hash', async () => {
        // Version 3 baked outgoing send returns into the frozen buffer while replay
        // also feeds those sends live. The track's content hash is unchanged, so only
        // the bake version can mark it stale.
        const unsub = initStalenessDetection();

        const preLiveSendsTrack = {
            id: 't1',
            sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: { ...CURRENT_RENDER_SETTINGS, bakeVersion: 3 },
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [preLiveSendsTrack as any], selectedTrackId: null });
        await vi.waitFor(() => expect(updateTrack).toHaveBeenCalledTimes(1));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected the version 3 take to be marked stale');
        }
        expect(call[0]).toBe('t1');
        expect(call[1](preLiveSendsTrack as any).freezeState.status).toBe('stale');
        unsub();
    });

    it('marks a take frozen under bakeVersion 4 stale before Knead pitch edits print', async () => {
        // Version 4 froze a track without its clip Knead edits. The same project
        // now plays and exports those edits, so an existing take must be re-frozen
        // even though staleness detection records its first sighting without hashing.
        const unsub = initStalenessDetection();

        const preKneadEditsTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: {
                status: 'frozen',
                sourceContentHash: 'mock-hash',
                renderSettings: { ...CURRENT_RENDER_SETTINGS, bakeVersion: 4 },
            },
            clips: [],
            devices: [],
        };
        trackStore.set({ tracks: [preKneadEditsTrack as any], selectedTrackId: null });
        await vi.waitFor(() => expect(updateTrack).toHaveBeenCalledTimes(1));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected the version 4 take to be marked stale');
        }
        expect(call[0]).toBe('t1');
        expect(call[1](preKneadEditsTrack as any).freezeState.status).toBe('stale');
        unsub();
    });

    it('sets status to stale if frozen track content hash changes', async () => {
        // Initial state with a frozen track
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [],
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        const unsub = initStalenessDetection();

        vi.mocked(digestFreezePrintInput).mockReturnValue('new-hash');

        // Mutate the clips array reference to trigger detection
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [{}], // new reference
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).toHaveBeenCalled();
        expect(updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));

        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('expected updateTrack to be called');
        }
        const updater = call[1];
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('expected a track in the store');
        }
        const updatedTrack = updater(track);

        expect(updatedTrack.freezeState.status).toBe('stale');
        unsub();
    });

    it('does not set status to stale if hash remains the same despite reference change', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'same-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [],
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        const unsub = initStalenessDetection();

        vi.mocked(digestFreezePrintInput).mockReturnValue('same-hash');

        // Mutate the clips array reference
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'same-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [{}], // new reference
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('ignores a track that was not present in the previous state', async () => {
        trackStore.set({ tracks: [], selectedTrackId: null });
        const unsub = initStalenessDetection();

        // A brand-new frozen track appears; it has no prevTrack → continue.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [{}],
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('detects staleness when only the devices chain reference changes', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [],
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        const unsub = initStalenessDetection();
        vi.mocked(digestFreezePrintInput).mockReturnValue('new-hash');

        // Same clips reference, but a new devices array reference.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [],
                    devices: [{ type: 'Reverb' }],
                } as any,
            ],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).toHaveBeenCalled();
        expect(updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));
        unsub();
    });

    it('skips evaluation when the new state is null (store torn down)', async () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [],
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });
        const unsub = initStalenessDetection();

        // Tear the store down — the subscriber receives a null state.
        trackStore.set(null);

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('skips evaluation when there was no previous state captured at init', async () => {
        // Initialise while the store is empty so prevState is captured as null.
        trackStore.set(null);
        const unsub = initStalenessDetection();

        // A real state arrives, but there is no baseline to compare against.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: [],
                    midiFx: [],
                    freezeState: {
                        status: 'frozen',
                        sourceContentHash: 'old-hash',
                        renderSettings: CURRENT_RENDER_SETTINGS,
                    },
                    clips: [{}],
                    devices: [],
                } as any,
            ],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('does not recompute the hash of an unfrozen track present in both states', async () => {
        // The track exists in the previous state and stays unfrozen — the
        // frozen-status guard short-circuits before any hashing.
        const unfrozenTrack = {
            id: 't1',
            sends: [],
            midiFx: [],
            freezeState: { status: 'unfrozen' },
            clips: [{}] as never[],
            devices: [] as never[],
        } as any;
        trackStore.set({ tracks: [unfrozenTrack], selectedTrackId: null });
        const unsub = initStalenessDetection();

        // Re-set with a new clips reference but still unfrozen.
        trackStore.set({
            tracks: [{ ...unfrozenTrack, clips: [{}] as never[] }],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });

    it('does not digest a frozen track rebuilt around the same field values', async () => {
        // A write to another track rebuilds this one's object, but keeps each field's reference.
        const sharedClips = [] as never[];
        const sharedDevices = [] as never[];
        const sharedFreezeState = {
            status: 'frozen',
            sourceContentHash: 'old-hash',
            renderSettings: CURRENT_RENDER_SETTINGS,
        };
        const sharedSends: Track['sends'] = [];
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: sharedSends,
                    midiFx: [],
                    freezeState: sharedFreezeState,
                    clips: sharedClips,
                    devices: sharedDevices,
                } as any,
            ],
            selectedTrackId: null,
        });
        const unsub = initStalenessDetection();

        // Re-set carrying the SAME field references → no ref change → no digest.
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    sends: sharedSends,
                    midiFx: [],
                    freezeState: sharedFreezeState,
                    clips: sharedClips,
                    devices: sharedDevices,
                } as any,
            ],
            selectedTrackId: null,
        });

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(digestFreezePrintInput).not.toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
        unsub();
    });
});
