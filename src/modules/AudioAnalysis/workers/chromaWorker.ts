import { chromaFromSamples, type ChromaFromSamplesInput } from '../services/chromaFromSamples';

self.onmessage = (event: MessageEvent<ChromaFromSamplesInput>) => {
    self.postMessage(chromaFromSamples(event.data));
};
