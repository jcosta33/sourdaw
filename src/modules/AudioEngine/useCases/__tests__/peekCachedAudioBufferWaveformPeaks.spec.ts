import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { flushIndexedDbTasks, installFakeAudioIndexedDb } from '../../stores/__tests__/fakeAudioBufferIndexedDb';
import { setDurableAudioBufferOwnershipProvider } from '../../stores/durableAudioBufferOwnership';
import { cacheAudioBuffer } from '../cacheAudioBuffer';
import { configureHistoryAudioBufferReferences } from '../configureHistoryAudioBufferReferences';
import { configureLiveAudioBufferReferences } from '../configureLiveAudioBufferReferences';
import { getCachedAudioBufferWaveformPeaks } from '../getCachedAudioBufferWaveformPeaks';
import { holdAudioBufferForSession } from '../holdAudioBufferForSession';
import { peekCachedAudioBufferWaveformPeaks } from '../peekCachedAudioBufferWaveformPeaks';

/** The most buffers the cache keeps when nothing protects them. */
const RESIDENT_CAP = 64;

class ToneBuffer {
    readonly numberOfChannels = 1;
    readonly sampleRate = 48_000;
    readonly length = 4;
    readonly duration = 4 / 48_000;
    private readonly samples = new Float32Array([0.25, -0.5, 0.75, -1]);

    getChannelData(): Float32Array<ArrayBuffer> {
        return this.samples;
    }

    copyFromChannel(destination: Float32Array<ArrayBuffer>): void {
        destination.set(this.samples.subarray(0, destination.length));
    }

    copyToChannel(source: Float32Array<ArrayBuffer>): void {
        this.samples.set(source);
    }
}

function hold(bufferId: string): void {
    holdAudioBufferForSession({ bufferId, buffer: new ToneBuffer() });
}

function peek(bufferId: string): Float32Array | null {
    return peekCachedAudioBufferWaveformPeaks({ bufferId, numBins: 4 });
}

/** Fills the cache with `<prefix>-0` as its oldest buffer and `<prefix>-1` next. */
function fillCache(prefix: string): void {
    for (let index = 0; index < RESIDENT_CAP; index += 1) {
        hold(`${prefix}-${index}`);
    }
}

describe('peekCachedAudioBufferWaveformPeaks', () => {
    beforeAll(() => {
        configureLiveAudioBufferReferences(() => []);
        configureHistoryAudioBufferReferences(() => []);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('returns null for a buffer that is not loaded', () => {
        expect(peek('never-loaded')).toBeNull();
    });

    it('returns the same peaks as the counted read', () => {
        hold('shared');

        const peeked = peek('shared');

        expect(Array.from(peeked ?? [])).toEqual([0.25, 0.5, 0.75, 1]);
        expect(getCachedAudioBufferWaveformPeaks({ bufferId: 'shared', numBins: 4 })).toBe(peeked);
    });

    it('evicts the oldest buffer when nothing read it', () => {
        fillCache('unread');

        hold('unread-overflow');

        expect(peek('unread-0')).toBeNull();
        expect(peek('unread-1')).not.toBeNull();
    });

    it('evicts that same oldest buffer after a display read of it', () => {
        fillCache('drawn');
        expect(peek('drawn-0')).not.toBeNull();

        hold('drawn-overflow');

        expect(peek('drawn-0')).toBeNull();
        expect(peek('drawn-1')).not.toBeNull();
    });

    it('writes no access stamp, where the counted read does', async () => {
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        setDurableAudioBufferOwnershipProvider(() => Promise.resolve([]));
        const storage = installFakeAudioIndexedDb();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
        cacheAudioBuffer({ bufferId: 'stored', buffer: new ToneBuffer() });
        await vi.waitFor(() => expect(storage.committedMeta.get('stored')?.lastAccessed).toBe(1_000));

        // Past the window inside which repeated reads share one stamp.
        clock.mockReturnValue(121_000);
        expect(peek('stored')).not.toBeNull();
        await flushIndexedDbTasks();

        expect(storage.committedMeta.get('stored')?.lastAccessed).toBe(1_000);

        getCachedAudioBufferWaveformPeaks({ bufferId: 'stored', numBins: 4 });

        await vi.waitFor(() => expect(storage.committedMeta.get('stored')?.lastAccessed).toBe(121_000));
    });
});
