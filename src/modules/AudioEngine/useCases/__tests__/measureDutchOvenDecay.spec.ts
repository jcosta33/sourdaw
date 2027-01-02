import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AudioEngine } from '../../models/AudioEngineState';
import { registerAudioEngine } from '../engineAccess/audioEngineToken';
import { measureDutchOvenDecay } from '../measureDutchOvenDecay';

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

/** A signal nothing aborts. */
function uncancelled(): AbortSignal {
    return new AbortController().signal;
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
        (error: unknown) => (error instanceof Error || error instanceof DOMException ? error.name : error)
    );
}

describe('measureDutchOvenDecay', () => {
    beforeEach(() => {
        FakeWorker.created = [];
        compiled.fetch.mockReset().mockResolvedValue(compiled.module);
        vi.stubGlobal('Worker', FakeWorker);
        registerAudioEngine({ context: { sampleRate: 96_000 } } as unknown as AudioEngine);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('measures in a Worker of its own at the session sample rate and terminates it on the answer', async () => {
        const measurement = measureDutchOvenDecay({ decay: 0.1 }, uncancelled());
        const worker = await startedWorker(0);
        expect(worker.posted).toEqual([
            { parameterValues: { decay: 0.1 }, sampleRate: 96_000, wasmModule: compiled.module },
        ]);
        worker.answer({ type: 'measured', decay: REVERSE });

        await expect(measurement).resolves.toEqual(REVERSE);
        expect(FakeWorker.alive()).toEqual([]);
    });

    it('terminates the Worker of a cancelled measurement and leaves every other running', async () => {
        const controller = new AbortController();
        const cancelled = rejectionName(measureDutchOvenDecay({ decay: 0.1 }, controller.signal));
        const running = await startedWorker(0);
        const other = measureDutchOvenDecay({ decay: 0.2 }, uncancelled());
        const worker = await startedWorker(1);

        expect(FakeWorker.alive()).toEqual([running, worker]);
        controller.abort();

        await expect(cancelled).resolves.toBe('AbortError');
        expect(FakeWorker.alive()).toEqual([worker]);
        worker.answer({ type: 'measured', decay: FREEZE });
        await expect(other).resolves.toEqual(FREEZE);
    });

    it('starts no Worker for a measurement cancelled before its module arrived', async () => {
        const controller = new AbortController();
        const cancelled = rejectionName(measureDutchOvenDecay({ decay: 0.1 }, controller.signal));

        controller.abort();

        await expect(cancelled).resolves.toBe('AbortError');
        expect(FakeWorker.created).toHaveLength(0);
    });

    it('rejects what the Worker fails on and terminates it', async () => {
        const failing = measureDutchOvenDecay({ decay: 0.1 }, uncancelled());
        const worker = await startedWorker(0);
        worker.answer({ type: 'failed', message: 'unreachable executed' });

        await expect(failing).rejects.toThrow('Dutch Oven decay worker failed: unreachable executed');
        expect(worker.terminated).toBe(true);
    });

    it('rejects when the Worker crashes or its answer cannot be read', async () => {
        const crashed = measureDutchOvenDecay({ decay: 0.1 }, uncancelled());
        const crashing = await startedWorker(0);
        crashing.onerror?.({ message: 'out of memory' } as ErrorEvent);
        await expect(crashed).rejects.toThrow('Dutch Oven decay worker failed: out of memory');
        expect(crashing.terminated).toBe(true);

        const garbled = measureDutchOvenDecay({ decay: 0.2 }, uncancelled());
        const garbling = await startedWorker(1);
        garbling.onmessageerror?.();
        await expect(garbled).rejects.toThrow('Dutch Oven decay worker failed: it sent an unreadable message');
        expect(garbling.terminated).toBe(true);
    });

    it('rejects with the module failure and starts no Worker for it', async () => {
        const failure = new Error('wasm unavailable');
        compiled.fetch.mockRejectedValueOnce(failure);

        await expect(measureDutchOvenDecay({ decay: 0.1 }, uncancelled())).rejects.toBe(failure);
        expect(FakeWorker.created).toHaveLength(0);
    });
});
