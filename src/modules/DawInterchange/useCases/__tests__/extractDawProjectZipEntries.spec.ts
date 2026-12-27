import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { ZipArchiveError } from '#/infra/archive/extractGuardedZip';

import {
    type DawProjectZipWorkerRequest,
    type DawProjectZipWorkerResponse,
} from '../../models/DawProjectZipWorkerProtocol';
import { extractDawProjectZipEntries } from '../../repositories/extractDawProjectZipEntries';
import { readDawProjectZip } from '../readDawProjectZip';

/**
 * Mirrors `extractSingleGuardedZipEntry.spec.ts` in `#/infra/archive`: proves
 * the Worker lifecycle (transfer, terminate, abort, error propagation)
 * without depending on a real Worker implementation in the test environment.
 *
 * `postMessage` actually performs the structured-clone transfer via
 * `structuredClone(message, { transfer })` (Node 17+, available under
 * Vitest) instead of being a bare spy. A real `Worker.postMessage` detaches
 * every buffer named in `transfer`; a spy that never transfers cannot catch
 * a caller that reuses an already-detached buffer across two calls (issue
 * #3317's DataCloneError on `readAudioAssets`), because the archive bytes
 * stay attached and readable no matter how many times they are "posted".
 */
class ControlledWorker {
    static instances: ControlledWorker[] = [];
    static postMessageError: Error | undefined;
    static constructorError: Error | undefined;
    messageHandlerBeforePostMessage: ((event: MessageEvent<DawProjectZipWorkerResponse>) => void) | null = null;
    received: DawProjectZipWorkerRequest | undefined;
    onmessage: ((event: MessageEvent<DawProjectZipWorkerResponse>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    postMessage = vi.fn<(message: DawProjectZipWorkerRequest, transfer: Transferable[]) => void>(
        (message, transfer) => {
            this.messageHandlerBeforePostMessage = this.onmessage;
            if (ControlledWorker.postMessageError) {
                throw ControlledWorker.postMessageError;
            }
            this.received = structuredClone(message, { transfer });
        }
    );
    terminate = vi.fn();

    constructor() {
        if (ControlledWorker.constructorError) {
            throw ControlledWorker.constructorError;
        }
        ControlledWorker.instances.push(this);
    }

    respond(response: unknown): void {
        this.onmessage?.({ data: response } as MessageEvent<DawProjectZipWorkerResponse>);
    }
}

function expectWorkerCleanedUp(worker: ControlledWorker, remove: ReturnType<typeof vi.spyOn>): void {
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(worker.onmessageerror).toBeNull();
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
}

async function expectStaleEventsIgnored(
    worker: ControlledWorker,
    staleMessage: (event: MessageEvent<DawProjectZipWorkerResponse>) => void,
    controller: AbortController,
    remove: ReturnType<typeof vi.spyOn>
): Promise<void> {
    staleMessage({ data: { type: 'success', entries: {} } } as MessageEvent<DawProjectZipWorkerResponse>);
    controller.abort();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(worker.onmessageerror).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
}

const malformedReplies: Array<{ label: string; reply: unknown }> = [
    { label: 'null reply', reply: null },
    { label: 'undefined reply', reply: undefined },
    { label: 'string reply', reply: 'not a response' },
    { label: 'number reply', reply: 42 },
    { label: 'plain array reply', reply: [] },
    { label: 'missing type', reply: {} },
    { label: 'unknown type', reply: { type: 'unknown', entries: {} } },
    { label: 'success missing entries', reply: { type: 'success' } },
    { label: 'error missing message', reply: { type: 'error' } },
    { label: 'error non-string message', reply: { type: 'error', message: 42 } },
    { label: 'null entries', reply: { type: 'success', entries: null } },
    { label: 'array entries', reply: { type: 'success', entries: [] } },
    { label: 'string entries', reply: { type: 'success', entries: 'not entries' } },
    { label: 'non-plain entries', reply: { type: 'success', entries: new Map() } },
    { label: 'typed-array leaf', reply: { type: 'success', entries: { 'project.xml': new Uint8Array([1]) } } },
    { label: 'array carrier with success shape', reply: Object.assign([], { type: 'success', entries: {} }) },
    {
        label: 'array carrier with error shape',
        reply: Object.assign([], { type: 'error', message: 'spoofed error' }),
    },
    { label: 'Date carrier with success shape', reply: Object.assign(new Date(), { type: 'success', entries: {} }) },
    { label: 'Map carrier with success shape', reply: Object.assign(new Map(), { type: 'success', entries: {} }) },
    { label: 'Set carrier with success shape', reply: Object.assign(new Set(), { type: 'success', entries: {} }) },
    { label: 'RegExp carrier with success shape', reply: Object.assign(/daw/, { type: 'success', entries: {} }) },
    {
        label: 'Error carrier with success shape',
        reply: Object.assign(new Error('x'), { type: 'success', entries: {} }),
    },
    {
        label: 'Uint8Array carrier with success shape',
        reply: Object.assign(new Uint8Array([1]), { type: 'success', entries: {} }),
    },
    {
        label: 'entries with __proto__ key',
        reply: {
            type: 'success',
            entries: Object.defineProperty({}, '__proto__', { value: new ArrayBuffer(1), enumerable: true }),
        },
    },
    {
        label: 'entries with constructor key',
        reply: {
            type: 'success',
            entries: Object.defineProperty({}, 'constructor', { value: new ArrayBuffer(1), enumerable: true }),
        },
    },
    {
        label: 'entries with prototype key',
        reply: {
            type: 'success',
            entries: Object.defineProperty({}, 'prototype', { value: new ArrayBuffer(1), enumerable: true }),
        },
    },
];

const malformedReplyCases = (['header', 'audio'] as const).flatMap((phase) =>
    malformedReplies.map(({ label, reply }) => ({ phase, label, reply }))
);

beforeEach(() => {
    ControlledWorker.instances = [];
    ControlledWorker.postMessageError = undefined;
    ControlledWorker.constructorError = undefined;
    vi.stubGlobal('Worker', ControlledWorker);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('extractDawProjectZipEntries', () => {
    it.each(['header', 'audio'] as const)('rejects a lost %s reply at the deadline', async (phase) => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const promise = extractDawProjectZipEntries({
            bytes: new Uint8Array([1]),
            phase,
            restrictLimits: {},
            signal: controller.signal,
        });
        const outcome = promise.then(
            () => 'resolved',
            (error: Error) => error.message
        );
        const worker = ControlledWorker.instances[0];
        assert(worker);
        const stale = worker.onmessage;
        assert(stale);
        await vi.advanceTimersByTimeAsync(120_000);
        await Promise.resolve();
        expect(await Promise.race([outcome, Promise.resolve('pending')])).toMatch(/timed out/i);
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();
        expect(worker.onmessageerror).toBeNull();
        expect(remove).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        stale({ data: { type: 'success', entries: {} } } as MessageEvent<DawProjectZipWorkerResponse>);
        controller.abort();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(worker.terminate).toHaveBeenCalledOnce();
        expect(remove).toHaveBeenCalledOnce();
        vi.useRealTimers();
    });

    it.each(['header', 'audio'] as const)('rejects malformed %s replies', async (phase) => {
        const promise = extractDawProjectZipEntries({ bytes: new Uint8Array([1]), phase, restrictLimits: {} });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        worker.respond({ type: 'success', entries: { invalid: 'not a buffer' } });
        await expect(promise).rejects.toThrow('Invalid DAWproject ZIP extraction worker response');
        expect(worker.terminate).toHaveBeenCalledOnce();
    });

    it.each(malformedReplyCases)('rejects malformed $phase reply: $label', async ({ phase, reply }) => {
        const promise = extractDawProjectZipEntries({ bytes: new Uint8Array([1]), phase, restrictLimits: {} });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        worker.respond(reply);
        await expect(promise).rejects.toThrow('Invalid DAWproject ZIP extraction worker response');
        expect(worker.terminate).toHaveBeenCalledOnce();
    });

    it.each(['header', 'audio'] as const)('disposes the %s worker on terminal failures', async (phase) => {
        const failures: Array<{ dispatch: (worker: ControlledWorker) => void; expected: string }> = [
            {
                dispatch: (worker) => worker.onerror?.({ message: 'worker crash' } as ErrorEvent),
                expected: 'worker crash',
            },
            { dispatch: (worker) => worker.onmessageerror?.({} as MessageEvent), expected: 'unreadable' },
            {
                dispatch: (worker) => worker.respond({ type: 'error', message: 'bad archive' }),
                expected: 'bad archive',
            },
        ];
        for (const failure of failures) {
            vi.useFakeTimers();
            const controller = new AbortController();
            const remove = vi.spyOn(controller.signal, 'removeEventListener');
            const promise = extractDawProjectZipEntries({
                bytes: new Uint8Array([1]),
                phase,
                restrictLimits: {},
                signal: controller.signal,
            });
            const rejected = promise.then(
                () => 'resolved',
                (error: Error) => error.message
            );
            const worker = ControlledWorker.instances.at(-1);
            assert(worker);
            const stale = worker.onmessage;
            assert(stale);
            failure.dispatch(worker);
            expect(await rejected).toContain(failure.expected);
            expect(worker.terminate).toHaveBeenCalledOnce();
            expect(worker.onmessage).toBeNull();
            expect(worker.onerror).toBeNull();
            expect(worker.onmessageerror).toBeNull();
            expect(remove).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
            stale({ data: { type: 'success', entries: {} } } as MessageEvent<DawProjectZipWorkerResponse>);
            controller.abort();
            await vi.advanceTimersByTimeAsync(120_000);
            expect(worker.terminate).toHaveBeenCalledOnce();
            expect(worker.onmessage).toBeNull();
            expect(worker.onerror).toBeNull();
            expect(worker.onmessageerror).toBeNull();
            expect(remove).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
            vi.useRealTimers();
        }
    });

    it('rejects constructor failure', async () => {
        ControlledWorker.constructorError = new Error('constructor failed');
        await expect(
            extractDawProjectZipEntries({ bytes: new Uint8Array([1]), phase: 'header', restrictLimits: {} })
        ).rejects.toThrow('constructor failed');
        expect(ControlledWorker.instances).toHaveLength(0);
    });

    it('copies bounded views without detaching unrelated bytes', async () => {
        const backing = new Uint8Array([1, 2, 3, 4]);
        const promise = extractDawProjectZipEntries({
            bytes: backing.subarray(1, 3),
            phase: 'audio',
            restrictLimits: {},
        });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        const received = worker.received;
        assert(received);
        worker.respond({ type: 'success', entries: {} });
        await promise;
        expect([...backing]).toEqual([1, 2, 3, 4]);
        expect([...new Uint8Array(received.bytes)]).toEqual([2, 3]);
        expect(received.phase).toBe('audio');
        expect(worker.postMessage.mock.calls[0]?.[0].bytes.byteLength).toBe(0);
    });

    it('transfers bytes and the phase/limits to the worker and terminates after success', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const input = new Uint8Array([1, 2, 3]);
        const promise = extractDawProjectZipEntries({
            bytes: input,
            phase: 'header',
            restrictLimits: { maxArchiveBytes: 64 },
            signal: controller.signal,
        });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        const staleMessage = worker.onmessage;
        assert(staleMessage);
        const output = new Uint8Array([7, 8]);

        worker.respond({ type: 'success', entries: { 'project.xml': output.buffer } });

        await expect(promise).resolves.toEqual({ entries: { 'project.xml': output } });
        const [request, transfer] = worker.postMessage.mock.calls[0] ?? [];
        expect(request?.phase).toBe('header');
        expect(request?.restrictLimits).toEqual({ maxArchiveBytes: 64 });
        expect(request?.bytes).toBeInstanceOf(ArrayBuffer);
        expect(input.byteLength).toBe(0);
        expect(transfer).toEqual([request?.bytes]);
        expectWorkerCleanedUp(worker, remove);
        await expectStaleEventsIgnored(worker, staleMessage, controller, remove);
    });

    it('terminates and rejects worker-reported archive errors', async () => {
        const promise = extractDawProjectZipEntries({
            bytes: new Uint8Array([1]),
            phase: 'header',
            restrictLimits: {},
        });
        const worker = ControlledWorker.instances[0];

        worker?.respond({ type: 'error', message: 'DAWproject archive is missing project.xml at its root' });

        await expect(promise).rejects.toBeInstanceOf(ZipArchiveError);
        await expect(promise).rejects.toThrow(/missing project\.xml/i);
        expect(worker?.terminate).toHaveBeenCalledOnce();
    });

    it('terminates when transferring the request to the worker fails', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        ControlledWorker.postMessageError = new Error('transfer failed');

        const promise = extractDawProjectZipEntries({
            bytes: new Uint8Array([1]),
            phase: 'audio',
            restrictLimits: {},
            signal: controller.signal,
        });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        const staleMessage = worker.messageHandlerBeforePostMessage;
        assert(staleMessage);

        await expect(promise).rejects.toThrow('transfer failed');
        expectWorkerCleanedUp(worker, remove);
        await expectStaleEventsIgnored(worker, staleMessage, controller, remove);
    });

    it('rejects an already-aborted request without creating a worker', async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(
            extractDawProjectZipEntries({
                bytes: new Uint8Array([1]),
                phase: 'header',
                restrictLimits: {},
                signal: controller.signal,
            })
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(ControlledWorker.instances).toEqual([]);
    });

    it('terminates an in-flight worker on abort and ignores a late response', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const promise = extractDawProjectZipEntries({
            bytes: new Uint8Array([1]),
            phase: 'header',
            restrictLimits: {},
            signal: controller.signal,
        });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        const staleMessage = worker.onmessage;
        assert(staleMessage);

        controller.abort();

        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        expectWorkerCleanedUp(worker, remove);
        await expectStaleEventsIgnored(worker, staleMessage, controller, remove);
    });

    it('accepts a null-prototype reply record and terminates once', async () => {
        const promise = extractDawProjectZipEntries({
            bytes: new Uint8Array([1]),
            phase: 'header',
            restrictLimits: {},
        });
        const worker = ControlledWorker.instances[0];
        assert(worker);
        worker.respond(Object.assign(Object.create(null), { type: 'success', entries: {} }));
        await expect(promise).resolves.toEqual({ entries: {} });
        expect(worker.terminate).toHaveBeenCalledOnce();
    });
});

describe('readDawProjectZip — through a transferring fake worker (regression for issue #3317)', () => {
    it('completes both the header phase and readAudioAssets without detaching a reused buffer', async () => {
        const buffer = new ArrayBuffer(8);
        new Uint8Array(buffer).set([1, 2, 3, 4, 5, 6, 7, 8]);

        const resultPromise = readDawProjectZip(buffer);
        const headerWorker = ControlledWorker.instances[0];
        headerWorker?.respond({
            type: 'success',
            entries: { 'project.xml': Uint8Array.from(new TextEncoder().encode('<Project/>')).buffer },
        });
        const result = await resultPromise;
        expect(result.projectXml).toBe('<Project/>');

        const audioPromise = result.readAudioAssets();
        const audioWorker = ControlledWorker.instances[1];
        audioWorker?.respond({
            type: 'success',
            entries: { 'audio/kick.wav': Uint8Array.from(new TextEncoder().encode('kick')).buffer },
        });
        const audioAssets = await audioPromise;
        const secondAudioPromise = result.readAudioAssets();
        const secondAudioWorker = ControlledWorker.instances[2];
        secondAudioWorker?.respond({ type: 'success', entries: {} });
        await secondAudioPromise;

        expect(audioAssets.has('audio/kick.wav')).toBe(true);
        expect(headerWorker?.postMessage).toHaveBeenCalledOnce();
        expect(audioWorker?.postMessage).toHaveBeenCalledOnce();
        // The audio phase copies `buffer` before transferring the copy to the
        // worker (readDawProjectZip.ts's `copyArchiveBytes`); the caller's
        // original buffer must remain attached and unchanged afterward.
        expect(secondAudioWorker?.postMessage).toHaveBeenCalledOnce();
        expect([...new Uint8Array(buffer)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(buffer.byteLength).toBe(8);
        expect(buffer.detached).toBe(false);
    });
});
