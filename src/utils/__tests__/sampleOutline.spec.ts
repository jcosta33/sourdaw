import { describe, expect, it } from 'vitest';

import { readSampleOutline, readSamplePeaks } from '../sampleOutline';

describe('readSamplePeaks', () => {
    it('takes the loudest magnitude of each slice across the channels', async () => {
        const left = Float32Array.from([0.25, -0.5, 0, 0]);
        const right = Float32Array.from([0, 0, -0.75, 0.125]);

        const reading = readSamplePeaks(() => [left, right], 2, new AbortController().signal);

        await expect(reading).resolves.toEqual([0.5, 0.75]);
    });

    it('reads silence where there are no channels', async () => {
        await expect(readSamplePeaks(() => [], 3, new AbortController().signal)).resolves.toEqual([0, 0, 0]);
    });

    it('lets other work run between the slices of a long sample, and stops once abandoned', async () => {
        const job = new AbortController();
        const samples = new Float32Array(1_000_000);
        const reading = readSamplePeaks(() => [samples], 200, job.signal);

        // Queued behind the first slice's turn, so it runs only if the read yields again before it ends.
        setTimeout(() => job.abort(), 0);

        await expect(reading).resolves.toBeNull();
    });
});

describe('readSampleOutline', () => {
    it("keeps the sample's id, length and peaks, and nothing of its audio", async () => {
        const samples = new Float32Array(1000).fill(0.5);
        const buffer = { duration: 2, numberOfChannels: 1, getChannelData: () => samples } as unknown as AudioBuffer;

        const outline = await readSampleOutline('loop', buffer, new AbortController().signal);

        expect(outline).toEqual({ id: 'loop', durationSec: 2, peaks: Array.from({ length: 200 }, () => 0.5) });
    });

    it('reads every column from the audio the buffer holds by then, not from views taken before', async () => {
        let samples = new Float32Array(1_000_000).fill(0.5);
        const buffer = { duration: 2, numberOfChannels: 1, getChannelData: () => samples } as unknown as AudioBuffer;
        const reading = readSampleOutline('loop', buffer, new AbortController().signal);

        // Queued behind the first slice's turn, as a playback starting mid-read: a new copy, the old view emptied.
        setTimeout(() => {
            const taken = samples;
            samples = taken.slice();
            taken.fill(0);
        }, 0);

        await expect(reading).resolves.toMatchObject({ peaks: Array.from({ length: 200 }, () => 0.5) });
    });
});
