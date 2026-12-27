import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readMidiFile } from '../importMidiFile';

/**
 * `readMidiFile` spawns a real `Worker` in production. jsdom has no Worker
 * implementation, so these tests install a controllable stand-in on
 * `globalThis` and drive its `onmessage` by hand. That makes the failure paths
 * — a worker that answers with an error, and a worker that never answers at
 * all — directly observable.
 */
type PostMessage = (message: { type: string; buffer: ArrayBuffer }, transfer: ArrayBuffer[]) => void;

type WorkerStub = {
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: { message: string }) => void) | null;
    dispatchEvent: EventTarget['dispatchEvent'];
    addEventListener: EventTarget['addEventListener'];
    removeEventListener: EventTarget['removeEventListener'];
    postMessage: ReturnType<typeof vi.fn<PostMessage>>;
    terminate: ReturnType<typeof vi.fn>;
};

const workers: WorkerStub[] = [];
let sendError: unknown;

class StubWorker extends EventTarget implements WorkerStub {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: { message: string }) => void) | null = null;
    addEventListener = vi.fn(super.addEventListener.bind(this));
    removeEventListener = vi.fn(super.removeEventListener.bind(this));
    postMessage = vi.fn<PostMessage>(() => {
        if (sendError instanceof Error) {
            throw sendError;
        }
        if (sendError !== undefined) {
            // eslint-disable-next-line @typescript-eslint/only-throw-error -- fixture exercises normalization of a non-Error send failure
            throw sendError;
        }
    });
    terminate = vi.fn();

    constructor() {
        super();
        workers.push(this);
    }
}

function latestWorker(): WorkerStub {
    const worker = workers[workers.length - 1];
    if (!worker) {
        throw new Error('readMidiFile did not construct a worker');
    }
    return worker;
}

function fakeMidiFile(): File {
    return new File([new Uint8Array([0x4d, 0x54, 0x68, 0x64])], 'song.mid', { type: 'audio/midi' });
}

const originalWorker = Reflect.get(globalThis, 'Worker') as unknown;

describe('readMidiFile', () => {
    beforeEach(() => {
        workers.length = 0;
        sendError = undefined;
        Reflect.set(globalThis, 'Worker', StubWorker);
    });

    afterEach(() => {
        vi.useRealTimers();
        Reflect.set(globalThis, 'Worker', originalWorker);
    });

    it('retires immediately when sending throws', async () => {
        vi.useFakeTimers();
        sendError = new Error('send failed');
        const settled = readMidiFile(fakeMidiFile()).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        const worker = latestWorker();
        expect(await settled).toBe(sendError);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();
    });

    it('normalizes a non-Error send failure and retires the worker', async () => {
        vi.useFakeTimers();
        sendError = 'send failed';
        const settled = readMidiFile(fakeMidiFile()).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        const worker = latestWorker();
        const error = await settled;
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ message: 'MIDI import worker could not receive the request', cause: sendError });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retires on an unreadable message and allows a fresh attempt', async () => {
        vi.useFakeTimers();
        const settled = readMidiFile(fakeMidiFile()).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        const worker = latestWorker();
        const lateMessage = worker.onmessage;
        const lateError = worker.onerror;
        const listener = vi.mocked(worker.addEventListener).mock.calls.find(([type]) => type === 'messageerror')?.[1];
        worker.dispatchEvent(new MessageEvent('messageerror'));
        expect(listener).toBeDefined();
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();
        expect(worker.removeEventListener).toHaveBeenCalledWith('messageerror', listener);
        expect(await settled).toMatchObject({ _tag: 'Midi', message: 'MIDI import worker sent an unreadable message' });
        const next = readMidiFile(fakeMidiFile());
        await vi.advanceTimersByTimeAsync(0);
        const nextWorker = latestWorker();
        lateMessage?.(new MessageEvent('message', { data: { type: 'error', message: 'late' } }));
        lateError?.({ message: 'late' });
        worker.dispatchEvent(new MessageEvent('messageerror'));
        if (typeof listener === 'function') {
            listener.call(worker, new MessageEvent('messageerror'));
        }
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(nextWorker.terminate).not.toHaveBeenCalled();
        const call = nextWorker.postMessage.mock.calls[0];
        if (!call) {
            throw new TypeError('Expected the worker to receive a parse request');
        }
        const [request, transfer] = call;
        expect(request.type).toBe('parse');
        expect(transfer).toEqual([request.buffer]);
        const timing = { format: 0, ticksPerBeat: 96, events: [], complete: true };
        nextWorker.onmessage?.(
            new MessageEvent('message', {
                data: { type: 'parsed', tracks: [], declaredTrackCount: 0, truncated: false, timing },
            })
        );
        await expect(next).resolves.toEqual({ tracks: [], declaredTrackCount: 0, truncated: false, timing });
        expect(nextWorker.terminate).toHaveBeenCalledTimes(1);
    });

    it('resolves with the parsed tracks and truncation facts the worker posts back', async () => {
        const pending = readMidiFile(fakeMidiFile());
        await vi.waitFor(() => expect(workers).toHaveLength(1));
        const worker = latestWorker();

        const tracks = [{ name: 'Bass', notes: [], endTick: 960 }];
        const timing = {
            format: 1,
            ticksPerBeat: 480,
            complete: false,
            events: [
                {
                    kind: 'tempo',
                    tick: 0,
                    beat: 0,
                    sourceTrackIndex: 0,
                    eventOrdinal: 0,
                    microsecondsPerQuarterNote: 400001,
                },
            ],
        };
        worker.onmessage?.(
            new MessageEvent('message', {
                data: { type: 'parsed', tracks, declaredTrackCount: 2, truncated: true, timing },
            })
        );

        await expect(pending).resolves.toEqual({ tracks, declaredTrackCount: 2, truncated: true, timing });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('rejects with the worker-reported parse error', async () => {
        const pending = readMidiFile(fakeMidiFile());
        await vi.waitFor(() => expect(workers).toHaveLength(1));

        latestWorker().onmessage?.(
            new MessageEvent('message', { data: { type: 'error', message: 'Not a valid MIDI file' } })
        );

        await expect(pending).rejects.toMatchObject({ message: 'Not a valid MIDI file' });
    });

    it('retires on a worker crash', async () => {
        vi.useFakeTimers();
        const pending = readMidiFile(fakeMidiFile());
        await vi.advanceTimersByTimeAsync(0);
        const worker = latestWorker();
        worker.onerror?.({ message: 'crashed' });
        await expect(pending).rejects.toMatchObject({ message: 'crashed', _tag: 'Midi' });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects instead of hanging when the worker never answers', async () => {
        // Fake timers must be installed before the call so the guard timer is
        // the fake one; `advanceTimersByTimeAsync` also flushes the microtask
        // that resolves `file.arrayBuffer()`.
        vi.useFakeTimers();
        // Attach the rejection handler up front: the timer fires inside
        // `advanceTimersByTimeAsync`, before an `await expect(...).rejects`
        // could subscribe, which would surface as an unhandled rejection.
        const settled = readMidiFile(fakeMidiFile()).then(
            () => ({ outcome: 'resolved' as const }),
            (error: unknown) => ({ outcome: 'rejected' as const, error })
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(workers).toHaveLength(1);
        const worker = latestWorker();

        // Nothing is ever posted back — this is the stuck-worker case.
        await vi.advanceTimersByTimeAsync(30_000);

        expect(await settled).toEqual({
            outcome: 'rejected',
            error: expect.objectContaining({ message: 'MIDI import timed out after 30000 ms', _tag: 'Midi' }),
        });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('clears the pending timeout once the worker answers', async () => {
        vi.useFakeTimers();
        const pending = readMidiFile(fakeMidiFile());
        await vi.advanceTimersByTimeAsync(0);

        latestWorker().onmessage?.(
            new MessageEvent('message', {
                data: {
                    type: 'parsed',
                    tracks: [],
                    declaredTrackCount: 0,
                    truncated: false,
                    timing: { format: 0, ticksPerBeat: 96, events: [], complete: true },
                },
            })
        );
        await expect(pending).resolves.toEqual({
            tracks: [],
            declaredTrackCount: 0,
            truncated: false,
            timing: { format: 0, ticksPerBeat: 96, events: [], complete: true },
        });

        // A surviving timeout would fire here and reject an already-settled
        // promise, surfacing as an unhandled rejection.
        expect(vi.getTimerCount()).toBe(0);
    });
});
