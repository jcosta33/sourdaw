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

    static alive(): FakeWorker[] {
        return FakeWorker.created.filter((worker) => !worker.terminated);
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

/** The newest request lives in module state, so each case loads it afresh. */
async function loadMeasure() {
    vi.resetModules();
    const { registerAudioEngine } = await import('../engineAccess/audioEngineToken');
    registerAudioEngine({ context: { sampleRate: 96_000 } } as unknown as AudioEngine);
    const { measureDutchOvenDecay } = await import('../measureDutchOvenDecay');
    return measureDutchOvenDecay;
}

async function startedWorker(index: number): Promise<FakeWorker> {
    await vi.waitFor(() => {
        expect(FakeWorker.created[index]?.posted).toHaveLength(1);
    });
    return FakeWorker.created[index]!;
}

/** The name a measurement rejected with, observed from the moment it was asked for. */
function rejectionName(measurement: Promise<unknown>): Promise<unknown> {
    return measurement.then(
        () => 'resolved',
        (error: unknown) => (error instanceof DOMException ? error.name : error)
    );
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

    it('measures in a Worker of its own at the session sample rate and terminates it on the answer', async () => {
        const measure = await loadMeasure();

        const measurement = measure({ decay: 0.1 });
        const worker = await startedWorker(0);
        expect(worker.posted).toEqual([
            { parameterValues: { decay: 0.1 }, sampleRate: 96_000, wasmModule: compiled.module },
        ]);
        worker.answer({ type: 'measured', decay: REVERSE });

        await expect(measurement).resolves.toEqual(REVERSE);
        expect(FakeWorker.alive()).toEqual([]);
    });

    it('cancels the running measurement for a newer one', async () => {
        const measure = await loadMeasure();

        const replaced = rejectionName(measure({ decay: 0.1 }));
        const running = await startedWorker(0);
        const newest = measure({ decay: 0.2 });

        expect(running.terminated).toBe(true);
        await expect(replaced).resolves.toBe('AbortError');
        const worker = await startedWorker(1);
        running.answer({ type: 'measured', decay: REVERSE });
        worker.answer({ type: 'measured', decay: FREEZE });
        await expect(newest).resolves.toEqual(FREEZE);
    });

    it('keeps no more than one Worker alive through a run of requests', async () => {
        const measure = await loadMeasure();

        const replaced: Promise<unknown>[] = [];
        for (let index = 0; index < 3; index++) {
            replaced.push(rejectionName(measure({ decay: index })));
            await startedWorker(index);
            expect(FakeWorker.alive()).toHaveLength(1);
        }
        const newest = measure({ decay: 3 });
        const worker = await startedWorker(3);

        expect(FakeWorker.alive()).toEqual([worker]);
        await expect(Promise.all(replaced)).resolves.toEqual(['AbortError', 'AbortError', 'AbortError']);
        worker.answer({ type: 'measured', decay: REVERSE });
        await expect(newest).resolves.toEqual(REVERSE);
        expect(FakeWorker.alive()).toEqual([]);
    });

    it('starts no Worker for a request replaced before its module arrived', async () => {
        const measure = await loadMeasure();

        const replaced = rejectionName(measure({ decay: 0.1 }));
        const newest = measure({ decay: 0.2 });

        await expect(replaced).resolves.toBe('AbortError');
        const worker = await startedWorker(0);
        worker.answer({ type: 'measured', decay: REVERSE });
        await expect(newest).resolves.toEqual(REVERSE);
        expect(FakeWorker.created).toHaveLength(1);
    });

    it('rejects what the Worker fails on and terminates it', async () => {
        const measure = await loadMeasure();

        const failing = measure({ decay: 0.1 });
        const worker = await startedWorker(0);
        worker.answer({ type: 'failed', message: 'unreachable executed' });

        await expect(failing).rejects.toThrow('Dutch Oven decay worker failed: unreachable executed');
        expect(worker.terminated).toBe(true);
    });

    it('rejects when the Worker crashes or its answer cannot be read', async () => {
        const measure = await loadMeasure();

        const crashed = measure({ decay: 0.1 });
        const crashing = await startedWorker(0);
        crashing.onerror?.({ message: 'out of memory' } as ErrorEvent);
        await expect(crashed).rejects.toThrow('Dutch Oven decay worker failed: out of memory');
        expect(crashing.terminated).toBe(true);

        const garbled = measure({ decay: 0.2 });
        const garbling = await startedWorker(1);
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
