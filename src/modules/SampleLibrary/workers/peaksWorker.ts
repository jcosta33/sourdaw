import { readSamplePeaks } from '#/utils/sampleOutline';

import { type PeaksWorkerRequest } from '../models/SamplePeaks';

async function replyWithPeaks({ sounds, count }: PeaksWorkerRequest): Promise<void> {
    // Whoever asked ends the whole worker, so no read here is abandoned on its own.
    const { signal } = new AbortController();
    const peaks = await Promise.all(sounds.map((channels) => readSamplePeaks(() => channels, count, signal)));
    self.postMessage(peaks);
}

self.onmessage = (event: MessageEvent<PeaksWorkerRequest>): void => {
    void replyWithPeaks(event.data);
};
