import { chromaFromSamples, type ChromaFromSamplesInput } from '../transformers/chromaFromSamples';

self.onmessage = (event: MessageEvent<ChromaFromSamplesInput>) => {
    self.postMessage(chromaFromSamples(event.data));
};
