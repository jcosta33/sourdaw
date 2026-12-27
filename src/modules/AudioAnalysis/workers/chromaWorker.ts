import { chromaFromSamples, type ChromaFromSamplesInput } from '../transformers/chromaFromSamples';

self.onmessage = (event: MessageEvent<ChromaFromSamplesInput>) => {
    // Dedicated worker messages normally carry an empty origin.
    if (event.origin !== '' && event.origin !== self.location.origin) {
        return;
    }
    self.postMessage(chromaFromSamples(event.data));
};
