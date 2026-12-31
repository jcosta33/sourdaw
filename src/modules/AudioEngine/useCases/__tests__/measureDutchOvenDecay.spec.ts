import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AudioEngine } from '../../models/AudioEngineState';

import type { DutchOvenDecay, DutchOvenDecayWorkerReply } from '../../models/DutchOvenDecay';

const compiled = vi.hoisted(() => ({
    module: {} as WebAssembly.Module,
    fetch: vi.fn<() => Promise<WebAssembly.Module>>(),
}));

vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    fetchCompiledWasmModule: compiled.fetch,
}));

class FakeWorker {
    static created: FakeWorker[] = [];
    onmessage: ((event: MessageEvent<DutchOvenDecayWorkerReply>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    readonly posted: unknown[] = [];
    terminated = false;

    constructor() {
        FakeWorker.created.push(this);
    }

    postMessage(message: unknown): void {
        this.posted.push(message);
    }

    terminate(): void {
        this.terminated = true;
    }

    answer(reply: DutchOvenDecayWorkerReply): void {
        this.onmessage?.({ data: reply } as MessageEvent<DutchOvenDecayWorkerReply>);
    }
}

const REVERSE: DutchOvenDecay = { state: 'no-decay-time', cause: 'reverse' };
const FREEZE: DutchOvenDecay = { state: 'no-decay-time', cause: 'freeze' };

/** The queue and its Worker live in module state, so each case loads them afresh. */
async function loadMeasure() {
    vi.resetModules();
    const { registerAudioEngine } = await import('../engineAccess/audioEngineToken');
    registerAudioEngine({ context: { sampleRate: 96_000 } } as unknown as AudioEngine);
    const { measureDutchOvenDecay } = await import('../measureDutchOvenDecay');
    return measureDutchOvenDecay;
}

async function posted(worker: number, count: number): Promise<FakeWorker> {
    await vi.waitFor(() => {
        expect(FakeWorker.created[worker]?.posted).toHaveLength(count);
    });
    return FakeWorker.created[worker]!;
}

function request(decay: number) {
    return { parameterValues: { decay }, sampleRate: 96_000, wasmModule: compiled.module };
}

describe('measureDutchOvenDecay', () => {
    beforeEach(() => {
        FakeWorker.created = [];
        compiled.fetch.mockReset().mockResolvedValue(compiled.module);
        vi.stubGlobal('Worker', FakeWorker);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('runs one measurement at a time on one Worker, at the session sample rate', async () => {
        const measure = await loadMeasure();

        const first = measure({ decay: 0.1 });
        const second = measure({ decay: 0.2 });
        const worker = await posted(0, 1);
        expect(worker.posted).toEqual([request(0.1)]);

        worker.answer({ type: 'measured', decay: REVERSE });
        await expect(first).resolves.toEqual(REVERSE);
        await posted(0, 2);
        worker.answer({ type: 'measured', decay: FREEZE });

        await expect(second).resolves.toEqual(FREEZE);
        expect(worker.posted).toEqual([request(0.1), request(0.2)]);
        expect(FakeWorker.created).toHaveLength(1);
        expect(worker.terminated).toBe(false);
    });

    it('lets the running measurement finish and replaces the waiting one with the newest', async () => {
        const measure = await loadMeasure();

        const running = measure({ decay: 0.1 });
        const replaced = measure({ decay: 0.2 });
        const newest = measure({ decay: 0.3 });

        await expect(replaced).rejects.toHaveProperty('name', 'AbortError');
        const worker = await posted(0, 1);
        worker.answer({ type: 'measured', decay: REVERSE });
        await posted(0, 2);
        worker.answer({ type: 'measured', decay: FREEZE });

        await expect(running).resolves.toEqual(REVERSE);
        await expect(newest).resolves.toEqual(FREEZE);
        expect(worker.posted).toEqual([request(0.1), request(0.3)]);
    });

    it('rejects what the Worker fails on and measures the waiting request on a fresh Worker', async () => {
        const measure = await loadMeasure();

        const failing = measure({ decay: 0.1 });
        const next = measure({ decay: 0.2 });
        const failed = await posted(0, 1);
        failed.answer({ type: 'failed', message: 'unreachable executed' });

        await expect(failing).rejects.toThrow('Dutch Oven decay worker failed: unreachable executed');
        expect(failed.terminated).toBe(true);
        const fresh = await posted(1, 1);
        fresh.answer({ type: 'measured', decay: FREEZE });
        await expect(next).resolves.toEqual(FREEZE);
    });

    it('rejects when the Worker crashes or its answer cannot be read', async () => {
        const measure = await loadMeasure();

        const crashed = measure({ decay: 0.1 });
        const crashing = await posted(0, 1);
        crashing.onerror?.({ message: 'out of memory' } as ErrorEvent);
        await expect(crashed).rejects.toThrow('Dutch Oven decay worker failed: out of memory');
        expect(crashing.terminated).toBe(true);

        const garbled = measure({ decay: 0.2 });
        const garbling = await posted(1, 1);
        garbling.onmessageerror?.();
        await expect(garbled).rejects.toThrow('Dutch Oven decay worker failed: it sent an unreadable message');
        expect(garbling.terminated).toBe(true);
    });

    it('rejects with the module failure and starts no Worker for it', async () => {
        const measure = await loadMeasure();
        const failure = new Error('wasm unavailable');
        compiled.fetch.mockRejectedValueOnce(failure);

        await expect(measure({ decay: 0.1 })).rejects.toBe(failure);
        expect(FakeWorker.created).toHaveLength(0);
    });
});
