// Runs MLCEngine in a background thread so inference never blocks the main thread.
// Vite bundles this worker as a separate chunk.
import { WebWorkerMLCEngineHandler } from '@mlc-ai/web-llm';

const handler = new WebWorkerMLCEngineHandler();

self.onmessage = (msg: MessageEvent) => {
    handler.onmessage(msg);
};
