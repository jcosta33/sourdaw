import { describe, expect, it, vi } from 'vitest';

import { getCachedAudioBuffer } from '../getCachedAudioBuffer';
import { getCachedAudioBufferWaveformPeaks } from '../getCachedAudioBufferWaveformPeaks';
import { holdAudioBufferForSession } from '../holdAudioBufferForSession';
import { subscribeToAudioBufferCache } from '../subscribeToAudioBufferCache';

function constantBuffer(level: number): AudioBuffer {
    const samples = new Float32Array(128).fill(level);
    return {
        sampleRate: 48_000,
        length: samples.length,
        duration: samples.length / 48_000,
        numberOfChannels: 1,
        getChannelData: () => samples,
        copyFromChannel: () => undefined,
        copyToChannel: () => undefined,
    };
}

describe('subscribeToAudioBufferCache', () => {
    it('calls the listener once a written buffer can be read, until unsubscribed', () => {
        const buffer = constantBuffer(0.5);
        const read: (AudioBuffer | null)[] = [];
        const listener = vi.fn(() => {
            read.push(getCachedAudioBuffer({ bufferId: 'announced' }));
        });
        const unsubscribe = subscribeToAudioBufferCache(listener);

        holdAudioBufferForSession({ bufferId: 'announced', buffer });
        unsubscribe();
        holdAudioBufferForSession({ bufferId: 'announced', buffer: constantBuffer(0.25) });

        expect(listener).toHaveBeenCalledTimes(1);
        expect(read).toEqual([buffer]);
    });

    it('calls the listener with the replaced buffer’s peaks already dropped', () => {
        const readPeaks = () => [...getCachedAudioBufferWaveformPeaks({ bufferId: 'replaced', numBins: 1 })];
        holdAudioBufferForSession({ bufferId: 'replaced', buffer: constantBuffer(0.25) });
        expect(readPeaks()).toEqual([0.25]);

        let announced: number[] = [];
        const unsubscribe = subscribeToAudioBufferCache(() => {
            announced = readPeaks();
        });
        holdAudioBufferForSession({ bufferId: 'replaced', buffer: constantBuffer(0.75) });
        unsubscribe();

        expect(announced).toEqual([0.75]);
    });
});
