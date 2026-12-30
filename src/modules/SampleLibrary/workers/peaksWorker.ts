import { type PeaksWorkerRequest, readSamplePeaks } from '../models/SamplePeaks';

self.onmessage = (event: MessageEvent<PeaksWorkerRequest>): void => {
    const { sounds, count } = event.data;
    self.postMessage(sounds.map((channels) => readSamplePeaks(channels, count)));
};
