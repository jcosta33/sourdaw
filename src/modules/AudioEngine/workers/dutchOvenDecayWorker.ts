/// <reference lib="webworker" />
/**
 * Dutch Oven decay Worker. Renders on its own proof-chamber instance, so a
 * measurement never costs an audio thread anything.
 *
 * Long-lived, one request at a time.
 *
 *   ← DutchOvenDecayWorkerRequest
 *   → DutchOvenDecayWorkerReply
 */

import { type DutchOvenDecayWorkerReply, type DutchOvenDecayWorkerRequest } from '../models/DutchOvenDecay';
import { computeDutchOvenDecay } from '../transformers/computeDutchOvenDecay';
import { initSync, ProofChamberInstance } from '../wasm/proof_chamber.js';

function measure({ wasmModule, ...request }: DutchOvenDecayWorkerRequest): DutchOvenDecayWorkerReply {
    try {
        const { memory } = initSync({ module: wasmModule });
        const createEngine = (sampleRate: number) => new ProofChamberInstance(sampleRate);
        return { type: 'measured', decay: computeDutchOvenDecay({ memory, createEngine }, request) };
    } catch (error) {
        return { type: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
}

self.onmessage = ({ data }: MessageEvent<DutchOvenDecayWorkerRequest>): void => {
    self.postMessage(measure(data));
};
