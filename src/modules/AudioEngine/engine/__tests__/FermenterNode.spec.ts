import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { createFermenterNode, isFermenterDevice } from '../FermenterNode';
import { FERMENTER_IDX, TELEMETRY_SEQ_IDX } from '../telemetryAllocator';

function isInitSabMessage(value: unknown): value is { type: 'init-sab'; sab: SharedArrayBuffer; byteOffset: number } {
    return (
        typeof value === 'object' &&
        value !== null &&
        'type' in value &&
        value.type === 'init-sab' &&
        'sab' in value &&
        value.sab instanceof SharedArrayBuffer &&
        'byteOffset' in value &&
        typeof value.byteOffset === 'number'
    );
}

const createReadyHandshakeMock = vi.hoisted(() => vi.fn());

describe('isFermenterDevice', () => {
    it('should return true only for the fermenter device type string', () => {
        expect(isFermenterDevice('fermenter')).toBe(true);
        expect(isFermenterDevice('levain')).toBe(false);
    });
});

// Mock the worklet-init helpers so createFermenterNode resolves without a real
// AudioContext / worklet module / WASM fetch. The ready handshake resolves
// immediately so the factory completes.
vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn().mockResolvedValue({
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        commit: vi.fn(),
        release: vi.fn(),
    }),
    createReadyHandshake: createReadyHandshakeMock,
}));

beforeEach(() => {
    createReadyHandshakeMock.mockImplementation(() => ({
        promise: Promise.resolve({}),
        // Most surface tests start from an already-ready runtime.
        onMessage: vi.fn(() => 'late' as const),
        reject: vi.fn(() => 'late' as const),
        isSettled: () => true,
    }));
});

vi.mock('../../worklets/fermenterProcessor.ts?worker&url', () => ({ default: 'fermenter-processor-url' }));

// Bypass-entry voice release is owned by TrackNode.updateBypass, which calls
// `controller.allNotesOff()` when entering bypass. The node must therefore
// expose an `allNotesOff` surface posting the single worklet message the
// Fermenter processor honors (same message the transport-stop path posts) —
// without it, TrackNode's mechanism cannot cover Fermenter and held voices
// keep sounding through bypass.
describe('createFermenterNode allNotesOff surface', () => {
    let postMessage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        postMessage = vi.fn();
        const port = { postMessage, onmessage: null, close: vi.fn() };
        class FakeWorkletNode {
            port = port;
            connect = vi.fn();
            disconnect = vi.fn();
        }
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it('posts the allNotesOff worklet message', async () => {
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;
        const result = await createFermenterNode(ctx);
        postMessage.mockClear(); // drop the init postMessage

        result.allNotesOff();

        expect(postMessage).toHaveBeenCalledWith({ type: 'allNotesOff' });
    });

    it('setBypass only gates new notes — release is TrackNode-owned, no in-node post', async () => {
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;
        const result = await createFermenterNode(ctx);
        postMessage.mockClear();

        result.setBypass(true);

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('posts validated frame-addressed parameter automation as one worklet message', async () => {
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;
        const result = await createFermenterNode(ctx);
        postMessage.mockClear();
        const segments = [{ startFrame: 0, endFrame: 48_000, startValue: 200, endValue: 2_000 }];
        if (!result.scheduleParam || !result.acceptsScheduledParam) {
            throw new Error('Expected Fermenter automation controls');
        }

        result.scheduleParam('filterCutoff', segments);

        expect(result.acceptsScheduledParam('filterCutoff')).toBe(true);
        expect(result.acceptsScheduledParam('missing')).toBe(false);
        expect(postMessage).toHaveBeenCalledWith({ type: 'paramAutomation', paramId: 1, segments });

        postMessage.mockClear();
        result.scheduleParam('constructor', segments);

        expect(result.acceptsScheduledParam('constructor')).toBe(false);
        expect(postMessage).not.toHaveBeenCalled();
    });
});

// Full surface coverage: noteOn gating/clamping, noteOff, setParam finite/array
// rejection, setPatch, onTelemetry fan-out, the port onmessage telemetry vs
// handshake dispatch branch, connect/disconnect/destroy (incl. swallow path),
// and the suspended-AudioContext resume branch at factory entry.
describe('createFermenterNode message surface & lifecycle', () => {
    let postMessage: ReturnType<typeof vi.fn>;
    let closePort: ReturnType<typeof vi.fn>;
    let onmessageRef: { current: ((event: MessageEvent) => void) | null };
    let onprocessorerrorRef: { current: (() => void) | null };

    beforeEach(() => {
        postMessage = vi.fn();
        closePort = vi.fn();
        onmessageRef = { current: null };
        onprocessorerrorRef = { current: null };
        const port = {
            postMessage,
            close: closePort,
            set onmessage(fn: ((event: MessageEvent) => void) | null) {
                onmessageRef.current = fn;
            },
            get onmessage(): ((event: MessageEvent) => void) | null {
                return onmessageRef.current;
            },
        };
        class FakeWorkletNode {
            port = port;
            connect = vi.fn();
            disconnect = vi.fn();
            set onprocessorerror(fn: (() => void) | null) {
                onprocessorerrorRef.current = fn;
            }
            get onprocessorerror(): (() => void) | null {
                return onprocessorerrorRef.current;
            }
        }
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    async function makeNode(onFault?: (message: string) => void) {
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;
        return createFermenterNode(ctx, undefined, onFault);
    }

    function usePendingReadyHandshake(): void {
        createReadyHandshakeMock.mockImplementationOnce(() => {
            let settled = false;
            let resolveReady: (value: Record<string, unknown>) => void = () => {};
            let rejectReady: (error: Error) => void = () => {};
            const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
                resolveReady = resolve;
                rejectReady = reject;
            });
            const reject = (error: Error): 'error' | 'late' => {
                if (settled) {
                    return 'late';
                }
                settled = true;
                rejectReady(error);
                return 'error';
            };
            return {
                promise,
                onMessage: (event: MessageEvent): 'ready' | 'error' | 'late' | 'other' => {
                    const data: unknown = event.data;
                    if (!data || typeof data !== 'object' || !('type' in data)) {
                        return 'other';
                    }
                    if (data.type === 'ready') {
                        if (settled) {
                            return 'late';
                        }
                        settled = true;
                        resolveReady({ type: data.type });
                        return 'ready';
                    }
                    if (data.type === 'error') {
                        const message = 'message' in data ? String(data.message) : 'FermenterNode init error';
                        return reject(new Error(message));
                    }
                    return 'other';
                },
                reject,
                isSettled: () => settled,
            };
        });
    }

    it('reports one post-ready runtime fault and closes the failed processor port', async () => {
        const onFault = vi.fn();
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        const savedOnMessage = onmessageRef.current;
        const savedOnProcessorError = onprocessorerrorRef.current;
        expect(savedOnMessage).toBeTypeOf('function');
        expect(savedOnProcessorError).toBeTypeOf('function');
        savedOnMessage?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(result.ready).resolves.toMatchObject({ type: 'ready' });

        savedOnMessage?.({ data: { type: 'error', message: 'render failed' } } as MessageEvent);
        savedOnMessage?.({ data: { type: 'error', message: 'duplicate' } } as MessageEvent);
        savedOnProcessorError?.();

        expect(onFault).toHaveBeenCalledOnce();
        expect(onFault).toHaveBeenCalledWith('render failed');
        expect(closePort).toHaveBeenCalledOnce();
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();
    });

    it('rejects a pre-ready processor error without requesting graph recovery', async () => {
        const onFault = vi.fn();
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        const readyRejection = expect(result.ready).rejects.toThrow('init failed');

        onmessageRef.current?.({ data: { type: 'error', message: 'init failed' } } as MessageEvent);

        await readyRejection;
        expect(onFault).not.toHaveBeenCalled();
        expect(closePort).toHaveBeenCalledOnce();
    });

    it('reports one native processor error after ready and closes the failed port', async () => {
        const onFault = vi.fn();
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        const savedOnMessage = onmessageRef.current;
        const savedOnProcessorError = onprocessorerrorRef.current;
        expect(savedOnMessage).toBeTypeOf('function');
        expect(savedOnProcessorError).toBeTypeOf('function');
        savedOnMessage?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(result.ready).resolves.toMatchObject({ type: 'ready' });

        savedOnProcessorError?.();
        savedOnProcessorError?.();
        savedOnMessage?.({ data: { type: 'error', message: 'late after processorerror' } } as MessageEvent);

        expect(onFault).toHaveBeenCalledOnce();
        expect(onFault).toHaveBeenCalledWith('FermenterNode worklet processor failed');
        expect(closePort).toHaveBeenCalledOnce();
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();
    });

    it('ignores late error and processorerror callbacks fired via saved handlers after destroy', async () => {
        const onFault = vi.fn();
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        const savedOnMessage = onmessageRef.current;
        const savedOnProcessorError = onprocessorerrorRef.current;
        expect(savedOnMessage).toBeTypeOf('function');
        expect(savedOnProcessorError).toBeTypeOf('function');
        savedOnMessage?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(result.ready).resolves.toMatchObject({ type: 'ready' });
        closePort.mockClear();

        result.destroy();
        expect(closePort).toHaveBeenCalledOnce();
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();

        savedOnMessage?.({ data: { type: 'error', message: 'late after destroy' } } as MessageEvent);
        savedOnProcessorError?.();

        expect(onFault).not.toHaveBeenCalled();
        expect(closePort).toHaveBeenCalledOnce();
    });

    it('noteOn clamps velocity and forwards valid MIDI notes, including sampleFrame', async () => {
        const result = await makeNode();
        postMessage.mockClear();

        result.noteOn(60, 200, 12345);
        expect(postMessage).toHaveBeenCalledWith({
            type: 'noteOn',
            note: 60,
            velocity: 127,
            sampleFrame: 12345,
        });

        result.noteOn(48, -10);
        expect(postMessage).toHaveBeenLastCalledWith({
            type: 'noteOn',
            note: 48,
            velocity: 0,
            sampleFrame: undefined,
        });
    });

    it('noteOn is suppressed by out-of-range notes and by bypass', async () => {
        const result = await makeNode();
        postMessage.mockClear();

        result.noteOn(-1, 100); // below range
        result.noteOn(128, 100); // at/above range
        expect(postMessage).not.toHaveBeenCalled();

        result.setBypass(true);
        result.noteOn(60, 100); // valid note but bypassed
        expect(postMessage).not.toHaveBeenCalled();

        result.setBypass(false);
        result.noteOn(60, 100);
        expect(postMessage).toHaveBeenCalledTimes(1);
    });

    it('noteOff forwards the note (no range gate) with optional sampleFrame', async () => {
        const result = await makeNode();
        postMessage.mockClear();

        result.noteOff(72, 99);
        expect(postMessage).toHaveBeenCalledWith({ type: 'noteOff', note: 72, sampleFrame: 99 });
    });

    it('setParam forwards finite numbers and arrays, rejects NaN/Infinity', async () => {
        const result = await makeNode();
        postMessage.mockClear();

        result.setParam('cutoff', 440, 5);
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'cutoff', value: 440, sampleFrame: 5 });

        result.setParam('oscLevels', [0.1, 0.2]);
        expect(postMessage).toHaveBeenLastCalledWith({
            type: 'param',
            name: 'oscLevels',
            value: [0.1, 0.2],
            sampleFrame: undefined,
        });

        result.setParam('bad', Number.NaN);
        result.setParam('bad2', Number.POSITIVE_INFINITY);
        // Only the two valid calls forwarded.
        expect(postMessage).toHaveBeenCalledTimes(2);
    });

    it('setPatch forwards the patch object', async () => {
        const result = await makeNode();
        postMessage.mockClear();
        const patch = { waveform: 'saw', octave: 2 };

        result.setPatch(patch);

        expect(postMessage).toHaveBeenCalledWith({ type: 'patch', patch });
    });

    it('onmessage hands non-telemetry events to the ready handshake', async () => {
        await makeNode();
        const handshake = await import('#/infra/audioWorklet/workletInitShared');
        const { createReadyHandshake } = vi.mocked(handshake);
        // The factory calls createReadyHandshake exactly once; grab its result.
        const handshakeResult = createReadyHandshake.mock.results.at(-1)?.value as {
            onMessage: ReturnType<typeof vi.fn>;
        };
        expect(handshakeResult.onMessage).toBeTypeOf('function');

        onmessageRef.current!({ data: { type: 'ready' } } as MessageEvent);
        expect(handshakeResult.onMessage).toHaveBeenCalledTimes(1);
    });

    it('projects the processor lifecycle from the shared telemetry snapshot', async () => {
        const result = await makeNode();
        const initMessage = (postMessage.mock.calls as unknown[][]).map(([message]) => message).find(isInitSabMessage);
        if (initMessage === undefined) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const floats = new Float32Array(initMessage.sab, initMessage.byteOffset);
        const ints = new Int32Array(initMessage.sab, initMessage.byteOffset);
        floats[FERMENTER_IDX.lifecycle] = 3;
        Atomics.store(ints, TELEMETRY_SEQ_IDX, 2);

        expect(result.processorLifecycle()).toBe('sleep');

        onmessageRef.current!({ data: { type: 'error', message: 'render trap' } } as MessageEvent);
        expect(result.processorLifecycle()).toBeNull();
    });

    it('connect/disconnect/destroy drive the underlying worklet node', async () => {
        const result = await makeNode();
        // connect delegates to node.connect
        const dest = {} as AudioNode;
        result.connect(dest);
        // destroy disconnects then closes the port; calling disconnect after
        // must swallow the (re-)disconnect error.
        result.destroy();
        // Now disconnect() should catch without throwing.
        expect(() => result.disconnect()).not.toThrow();
    });

    it('posts dispose before closing the port on destroy, cancels telemetry rAF, and stays idempotent', async () => {
        const callOrder: string[] = [];
        postMessage.mockImplementation((msg: unknown) => {
            if (msg !== null && typeof msg === 'object' && 'type' in msg) {
                callOrder.push(`port.postMessage:${String(msg.type)}`);
            }
        });
        closePort.mockImplementation(() => {
            callOrder.push('port.close');
        });
        const requestAnimationFrameMock = vi.fn(() => 42);
        const cancelAnimationFrameMock = vi.fn();
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);

        const result = await makeNode();
        const initMessage = (postMessage.mock.calls as unknown[][]).map(([message]) => message).find(isInitSabMessage);
        if (initMessage === undefined) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const floats = new Float32Array(initMessage.sab, initMessage.byteOffset);
        const ints = new Int32Array(initMessage.sab, initMessage.byteOffset);
        floats[FERMENTER_IDX.lifecycle] = 3;
        Atomics.store(ints, TELEMETRY_SEQ_IDX, 2);
        expect(result.processorLifecycle()).toBe('sleep');

        result.onTelemetry(vi.fn());
        expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);

        callOrder.length = 0;
        postMessage.mockClear();
        closePort.mockClear();
        const disconnectSpy = vi.mocked(result.workletNode.disconnect);
        disconnectSpy.mockClear();

        result.destroy();
        result.destroy();

        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage).toHaveBeenCalledWith({ type: 'dispose' });
        expect(closePort).toHaveBeenCalledTimes(1);
        expect(disconnectSpy).toHaveBeenCalledTimes(1);
        expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(1);
        expect(cancelAnimationFrameMock).toHaveBeenCalledWith(42);
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();
        expect(result.processorLifecycle()).toBeNull();
        expect(callOrder).toEqual(['port.postMessage:dispose', 'port.close']);
    });

    it('still closes the port and clears handlers when posting dispose throws during destroy', async () => {
        const result = await makeNode();
        postMessage.mockClear();
        postMessage.mockImplementationOnce(() => {
            throw new Error('port already detached');
        });

        expect(() => result.destroy()).not.toThrow();
        expect(closePort).toHaveBeenCalledTimes(1);
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();
    });

    it('does not post dispose or double-close when destroy runs after a terminal runtime fault', async () => {
        const requestAnimationFrameMock = vi.fn(() => 77);
        const cancelAnimationFrameMock = vi.fn();
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);

        const onFault = vi.fn();
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        onmessageRef.current?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(result.ready).resolves.toMatchObject({ type: 'ready' });
        result.onTelemetry(vi.fn());
        postMessage.mockClear();
        closePort.mockClear();
        requestAnimationFrameMock.mockClear();

        onmessageRef.current?.({ data: { type: 'error', message: 'wasm trapped' } } as MessageEvent);
        expect(closePort).toHaveBeenCalledTimes(1);
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();
        expect(cancelAnimationFrameMock).toHaveBeenCalledWith(77);

        result.onTelemetry(vi.fn());
        expect(requestAnimationFrameMock).not.toHaveBeenCalled();

        result.destroy();

        expect(postMessage).not.toHaveBeenCalled();
        expect(closePort).toHaveBeenCalledTimes(1);
        expect(onFault).toHaveBeenCalledOnce();
    });

    it('closes the port before invoking onFault so re-entrant control writes and destroy never post', async () => {
        const resultRef: { current: Awaited<ReturnType<typeof makeNode>> | null } = { current: null };
        let portClosedBeforeOnFault = false;
        let onmessageClearedBeforeOnFault = false;
        const onFault = vi.fn(() => {
            portClosedBeforeOnFault = closePort.mock.calls.length === 1;
            onmessageClearedBeforeOnFault = onmessageRef.current === null;
            resultRef.current?.allNotesOff();
            resultRef.current?.destroy();
        });
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        resultRef.current = result;
        onmessageRef.current?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(result.ready).resolves.toMatchObject({ type: 'ready' });
        postMessage.mockClear();
        closePort.mockClear();

        onmessageRef.current?.({ data: { type: 'error', message: 're-entrant fault' } } as MessageEvent);

        expect(onFault).toHaveBeenCalledOnce();
        expect(onFault).toHaveBeenCalledWith('re-entrant fault');
        expect(portClosedBeforeOnFault).toBe(true);
        expect(onmessageClearedBeforeOnFault).toBe(true);
        expect(postMessage).not.toHaveBeenCalled();
        expect(closePort).toHaveBeenCalledTimes(1);
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();
    });

    it('ignores all control writes after a terminal runtime fault before destroy runs', async () => {
        const onFault = vi.fn();
        usePendingReadyHandshake();
        const result = await makeNode(onFault);
        onmessageRef.current?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(result.ready).resolves.toMatchObject({ type: 'ready' });
        postMessage.mockClear();
        closePort.mockClear();

        onmessageRef.current?.({ data: { type: 'error', message: 'post-ready trap' } } as MessageEvent);

        expect(closePort).toHaveBeenCalledTimes(1);
        expect(onmessageRef.current).toBeNull();
        expect(onprocessorerrorRef.current).toBeNull();

        result.noteOn(60, 100);
        result.noteOff(60);
        result.noteExpression({ note: 60, channel: 1, bendSemitones: 1.5, pressure: 0.5, slide: 0.25 });
        result.allNotesOff();
        result.setParam('cutoff', 440);
        result.scheduleParam?.('filterCutoff', [{ startFrame: 0, endFrame: 128, startValue: 200, endValue: 800 }]);
        result.setPatch({ filterCutoff: 500 });

        expect(postMessage).not.toHaveBeenCalled();
    });

    it('delivers an already settled sleeping voice count after telemetry registration', async () => {
        const requestAnimationFrameMock = vi.fn((_cb: FrameRequestCallback) => 91);
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        const result = await makeNode();
        const init = (postMessage.mock.calls as unknown[][]).map(([message]) => message).find(isInitSabMessage);
        if (init === undefined) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const floats = new Float32Array(init.sab, init.byteOffset);
        const seq = new Int32Array(init.sab, init.byteOffset);
        floats[FERMENTER_IDX.lifecycle] = 3;
        floats[3] = 1; // A measured zero encoded distinctly from the untouched slot.
        Atomics.store(seq, TELEMETRY_SEQ_IDX, 2);
        const callback = vi.fn();
        result.onTelemetry(callback);
        const poll = requestAnimationFrameMock.mock.calls.at(-1)?.[0];
        expect(poll).toBeTypeOf('function');
        poll?.(16);
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ activeVoices: 0 }));
        result.destroy();
    });

    it('skips an unwritten slot and reads a settled generation after counter wrap', async () => {
        const requestAnimationFrameMock = vi.fn((_cb: FrameRequestCallback) => 91);
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        const result = await makeNode();
        const init = (postMessage.mock.calls as unknown[][]).map(([message]) => message).find(isInitSabMessage);
        if (!init) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const floats = new Float32Array(init.sab, init.byteOffset);
        const seq = new Int32Array(init.sab, init.byteOffset);
        const callback = vi.fn();
        result.onTelemetry(callback);
        requestAnimationFrameMock.mock.calls.at(-1)?.[0](16);
        expect(callback).not.toHaveBeenCalled();
        floats[3] = 3;
        Atomics.store(seq, TELEMETRY_SEQ_IDX, -2);
        requestAnimationFrameMock.mock.calls.at(-1)?.[0](32);
        expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({ activeVoices: 2 }));
        floats[3] = 1;
        Atomics.store(seq, TELEMETRY_SEQ_IDX, 0);
        requestAnimationFrameMock.mock.calls.at(-1)?.[0](48);
        expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({ activeVoices: 0 }));
        result.destroy();
    });

    it('exits an already-queued telemetry poll without reading or rescheduling after destroy or fault', async () => {
        const requestAnimationFrameMock = vi.fn((_cb: FrameRequestCallback) => 91);
        const cancelAnimationFrameMock = vi.fn();
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);

        const destroyedNode = await makeNode();
        const destroyedInit = (postMessage.mock.calls as unknown[][])
            .map(([message]) => message)
            .find(isInitSabMessage);
        if (destroyedInit === undefined) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const destroyedSeqView = new Int32Array(destroyedInit.sab, destroyedInit.byteOffset);
        const onDestroyedTelemetry = vi.fn();
        destroyedNode.onTelemetry(onDestroyedTelemetry);
        const destroyedPoll = requestAnimationFrameMock.mock.calls.at(-1)?.[0];
        expect(destroyedPoll).toBeTypeOf('function');
        requestAnimationFrameMock.mockClear();

        Atomics.store(destroyedSeqView, TELEMETRY_SEQ_IDX, 2);
        destroyedNode.destroy();
        destroyedPoll?.(16);

        expect(onDestroyedTelemetry).not.toHaveBeenCalled();
        expect(requestAnimationFrameMock).not.toHaveBeenCalled();

        postMessage.mockClear();
        usePendingReadyHandshake();
        const faultedNode = await makeNode(vi.fn());
        onmessageRef.current?.({ data: { type: 'ready' } } as MessageEvent);
        await expect(faultedNode.ready).resolves.toMatchObject({ type: 'ready' });
        const faultedInit = (postMessage.mock.calls as unknown[][]).map(([message]) => message).find(isInitSabMessage);
        if (faultedInit === undefined) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const faultedSeqView = new Int32Array(faultedInit.sab, faultedInit.byteOffset);
        const onFaultedTelemetry = vi.fn();
        faultedNode.onTelemetry(onFaultedTelemetry);
        const faultedPoll = requestAnimationFrameMock.mock.calls.at(-1)?.[0];
        expect(faultedPoll).toBeTypeOf('function');
        requestAnimationFrameMock.mockClear();

        Atomics.store(faultedSeqView, TELEMETRY_SEQ_IDX, 2);
        onmessageRef.current?.({ data: { type: 'error', message: 'poll fault' } } as MessageEvent);
        faultedPoll?.(16);

        expect(onFaultedTelemetry).not.toHaveBeenCalled();
        expect(requestAnimationFrameMock).not.toHaveBeenCalled();
    });

    it('stops rescheduling telemetry rAF when destroy is called from inside the telemetry callback', async () => {
        const scheduledPoll: { current: FrameRequestCallback | null } = { current: null };
        const requestAnimationFrameMock = vi.fn((cb: FrameRequestCallback) => {
            scheduledPoll.current = cb;
            return 88;
        });
        const cancelAnimationFrameMock = vi.fn();
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);

        const result = await makeNode();
        const initMessage = (postMessage.mock.calls as unknown[][]).map(([message]) => message).find(isInitSabMessage);
        if (initMessage === undefined) {
            throw new Error('Expected Fermenter telemetry initialization');
        }
        const seqView = new Int32Array(initMessage.sab, initMessage.byteOffset);
        const onTelemetryData = vi.fn(() => {
            result.destroy();
        });
        result.onTelemetry(onTelemetryData);
        requestAnimationFrameMock.mockClear();

        new Float32Array(initMessage.sab, initMessage.byteOffset)[3] = 1;
        Atomics.store(seqView, TELEMETRY_SEQ_IDX, 2);
        scheduledPoll.current?.(16);

        expect(onTelemetryData).toHaveBeenCalledTimes(1);
        expect(requestAnimationFrameMock).not.toHaveBeenCalled();
    });

    it('ignores control writes and telemetry polling after destroy', async () => {
        const requestAnimationFrameMock = vi.fn(() => 99);
        const cancelAnimationFrameMock = vi.fn();
        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);

        const result = await makeNode();
        result.destroy();
        postMessage.mockClear();
        requestAnimationFrameMock.mockClear();

        result.noteOn(60, 100);
        result.noteOff(60);
        result.noteExpression({ note: 60, channel: 1, bendSemitones: 1.5, pressure: 0.5, slide: 0.25 });
        result.allNotesOff();
        result.setParam('cutoff', 440);
        result.scheduleParam?.('filterCutoff', [{ startFrame: 0, endFrame: 128, startValue: 200, endValue: 800 }]);
        result.setPatch({ filterCutoff: 500 });
        result.onTelemetry(vi.fn());

        expect(postMessage).not.toHaveBeenCalled();
        expect(requestAnimationFrameMock).not.toHaveBeenCalled();
    });

    it.each(['live', 'offline'] as const)(
        'rejects a pending ready handshake cleanly on %s destroy without invoking onFault or leaking unhandled rejections',
        async (mode) => {
            class FakeOfflineAudioContext {}
            vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
            const ctx = {
                currentTime: 0,
                state: mode === 'offline' ? 'suspended' : 'running',
            } as unknown as BaseAudioContext;
            if (mode === 'offline') {
                Object.setPrototypeOf(ctx, FakeOfflineAudioContext.prototype);
            }

            const unhandledRejections: unknown[] = [];
            const onUnhandledRejection = (reason: unknown): void => {
                unhandledRejections.push(reason);
            };
            process.on('unhandledRejection', onUnhandledRejection);

            try {
                const callOrder: string[] = [];
                postMessage.mockImplementation((msg: unknown) => {
                    if (msg !== null && typeof msg === 'object' && 'type' in msg) {
                        callOrder.push(`port.postMessage:${String(msg.type)}`);
                    }
                });
                closePort.mockImplementation(() => {
                    callOrder.push('port.close');
                });

                const onFault = vi.fn();
                usePendingReadyHandshake();
                const result = await createFermenterNode(ctx, undefined, onFault);
                callOrder.length = 0;
                postMessage.mockClear();
                closePort.mockClear();

                result.destroy();

                // Leave result.ready unawaited across a turn so an unobserved
                // teardown rejection would surface as an unhandledRejection.
                await new Promise((resolve) => setImmediate(resolve));
                expect(unhandledRejections).toEqual([]);

                await expect(result.ready).rejects.toThrow(/destroyed/i);
                expect(onFault).not.toHaveBeenCalled();
                expect(postMessage).toHaveBeenCalledTimes(1);
                expect(postMessage).toHaveBeenCalledWith({ type: 'dispose' });
                expect(closePort).toHaveBeenCalledTimes(1);
                expect(onmessageRef.current).toBeNull();
                expect(callOrder).toEqual(['port.postMessage:dispose', 'port.close']);
            } finally {
                process.off('unhandledRejection', onUnhandledRejection);
            }
        }
    );

    it('resume()s a suspended AudioContext at factory entry, but skips OfflineAudioContext', async () => {
        // Suspended AudioContext: resume should be awaited.
        const resume = vi.fn().mockResolvedValue(undefined);
        const suspendedCtx = {
            currentTime: 0,
            state: 'suspended',
            resume,
        } as unknown as AudioContext;
        // AudioContext is a stubbed global in jsdom? It may not exist. Stub it
        // so `instanceof AudioContext` is true for the fake context.
        class FakeAudioContext {}
        vi.stubGlobal('AudioContext', FakeAudioContext);
        // Re-assign prototype so instanceof holds.
        Object.setPrototypeOf(suspendedCtx, FakeAudioContext.prototype);

        await createFermenterNode(suspendedCtx);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('declares live and offline scheduling modes in processor options', async () => {
        const processorOptions: unknown[] = [];
        const port = {
            postMessage: vi.fn(),
            close: vi.fn(),
            onmessage: null,
        };
        class CapturingWorkletNode {
            port = port;
            connect = vi.fn();
            disconnect = vi.fn();

            constructor(_context: BaseAudioContext, _name: string, options: AudioWorkletNodeOptions) {
                processorOptions.push(options.processorOptions);
            }
        }
        class FakeOfflineAudioContext {}
        vi.stubGlobal('AudioWorkletNode', CapturingWorkletNode);
        vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);

        const liveContext = { state: 'running' } as unknown as BaseAudioContext;
        const offlineContext = { state: 'suspended' } as unknown as BaseAudioContext;
        Object.setPrototypeOf(offlineContext, FakeOfflineAudioContext.prototype);

        await createFermenterNode(liveContext);
        await createFermenterNode(offlineContext);

        expect(processorOptions).toEqual([
            expect.objectContaining({ schedulingMode: 'live' }),
            expect.objectContaining({ schedulingMode: 'offline' }),
        ]);
    });

    it('aborts WASM fetching before allocating an AudioWorkletNode', async () => {
        const workletInit = await import('#/infra/audioWorklet/workletInitShared');
        vi.mocked(workletInit.fetchWasmModule).mockImplementationOnce(
            () => new Promise<Awaited<ReturnType<typeof workletInit.fetchWasmModule>>>(() => {})
        );
        const allocation = vi.fn();
        class CountingWorkletNode {
            constructor() {
                allocation();
            }
        }
        vi.stubGlobal('AudioWorkletNode', CountingWorkletNode);
        const abortController = new AbortController();
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;

        const pending = createFermenterNode(ctx, undefined, undefined, abortController.signal);
        abortController.abort(new DOMException('Timed out', 'AbortError'));

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(allocation).not.toHaveBeenCalled();
    });

    it('observes a WASM rejection when cancellation lands after worklet registration', async () => {
        const workletInit = await import('#/infra/audioWorklet/workletInitShared');
        const abortController = new AbortController();
        const abortReason = new DOMException('Cancelled after registration', 'AbortError');
        const fetchFailure = new Error('late fetch failure');
        const rejectedFetch = Promise.reject<Awaited<ReturnType<typeof workletInit.fetchWasmModule>>>(fetchFailure);
        const observeFetchRejection = vi.spyOn(rejectedFetch, 'catch');
        vi.mocked(workletInit.fetchWasmModule).mockImplementationOnce(() => {
            abortController.abort(abortReason);
            return rejectedFetch;
        });
        const allocation = vi.fn();
        class CountingWorkletNode {
            constructor() {
                allocation();
            }
        }
        vi.stubGlobal('AudioWorkletNode', CountingWorkletNode);
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;

        const pending = createFermenterNode(ctx, undefined, undefined, abortController.signal);
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

        expect(observeFetchRejection).toHaveBeenCalledOnce();
        expect(allocation).not.toHaveBeenCalled();
    });

    it('releases an uncommitted module lease when AudioWorkletNode construction fails', async () => {
        const workletInit = await import('#/infra/audioWorklet/workletInitShared');
        const commit = vi.fn();
        const release = vi.fn();
        vi.mocked(workletInit.fetchWasmModule).mockResolvedValueOnce({
            module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
            commit,
            release,
        });
        class ThrowingWorkletNode {
            constructor() {
                throw new Error('processor construction failed');
            }
        }
        vi.stubGlobal('AudioWorkletNode', ThrowingWorkletNode);
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;

        await expect(createFermenterNode(ctx)).rejects.toThrow('processor construction failed');
        expect(release).toHaveBeenCalledOnce();
        expect(commit).not.toHaveBeenCalled();
    });

    it('commits the module lease after AudioWorkletNode construction succeeds', async () => {
        const workletInit = await import('#/infra/audioWorklet/workletInitShared');
        const commit = vi.fn();
        const release = vi.fn();
        vi.mocked(workletInit.fetchWasmModule).mockResolvedValueOnce({
            module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
            commit,
            release,
        });
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;

        await createFermenterNode(ctx);

        expect(commit).toHaveBeenCalledOnce();
        expect(release).not.toHaveBeenCalled();
    });

    it('rechecks cancellation at the resource-allocation boundary', async () => {
        const allocation = vi.fn();
        class CountingWorkletNode {
            constructor() {
                allocation();
            }
        }
        vi.stubGlobal('AudioWorkletNode', CountingWorkletNode);
        const boundaryAbort = new DOMException('Cancelled at boundary', 'AbortError');
        const throwIfAborted = vi.fn(() => {
            throw boundaryAbort;
        });
        const signal = {
            aborted: false,
            reason: undefined,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            throwIfAborted,
        } as unknown as AbortSignal;
        const ctx = { currentTime: 0, state: 'running' } as unknown as BaseAudioContext;

        await expect(createFermenterNode(ctx, undefined, undefined, signal)).rejects.toBe(boundaryAbort);
        expect(throwIfAborted).toHaveBeenCalledTimes(1);
        expect(allocation).not.toHaveBeenCalled();
    });
});

describe('Fermenter offline note admission', () => {
    class FakePort extends EventTarget {
        postMessage = vi.fn();
        close = vi.fn();
        start = vi.fn();
        onmessage: ((event: MessageEvent) => void) | null = null;

        receive(type: string): void {
            const event = new MessageEvent('message', { data: { type } });
            this.onmessage?.(event);
            this.dispatchEvent(event);
        }
    }

    class FakeWorkletNode extends EventTarget {
        port = new FakePort();
        disconnect = vi.fn();
        onprocessorerror: (() => void) | null = null;
    }

    beforeEach(async () => {
        const real = await vi.importActual<typeof import('#/infra/audioWorklet/workletInitShared')>(
            '#/infra/audioWorklet/workletInitShared'
        );
        createReadyHandshakeMock.mockImplementation(real.createReadyHandshake);
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
        class FakeOfflineContext {}
        vi.stubGlobal('OfflineAudioContext', FakeOfflineContext);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it('seals ordered notes and waits for the distinct admission receipt', async () => {
        const context = new OfflineAudioContext(2, 48_000, 48_000);
        const node = await createFermenterNode(context);
        const port = node.workletNode.port as unknown as FakePort;
        port.receive('ready');
        await node.ready;
        port.postMessage.mockClear();
        node.noteOff(60, 512, 2);
        node.noteOn(60, 200, 0, 2);
        node.noteExpression({ note: 60, channel: 2, bendSemitones: 1, pressure: 0.5, slide: 0, sampleFrame: 0 });
        expect(port.postMessage).not.toHaveBeenCalled();
        const admit = node.admitOfflineNotes;
        if (!admit) {
            throw new Error('Missing offline admission');
        }
        const pending = admit(new AbortController().signal);
        const settled = vi.fn();
        void pending.then(settled, settled);
        expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'admit-offline-fermenter-notes',
            notes: [
                { type: 'noteOn', note: 60, velocity: 127, sampleFrame: 0, channel: 2 },
                {
                    type: 'noteExpression',
                    note: 60,
                    channel: 2,
                    bendSemitones: 1,
                    pressure: 0.5,
                    slide: 0,
                    sampleFrame: 0,
                },
                { type: 'noteOff', note: 60, sampleFrame: 512, channel: 2 },
            ],
        });
        port.receive('ready');
        const channel = new MessageChannel();
        await new Promise<void>((resolve) => {
            channel.port1.onmessage = () => {
                channel.port1.close();
                channel.port2.close();
                resolve();
            };
            channel.port2.postMessage(null);
        });
        expect(settled).not.toHaveBeenCalled();
        await expect(admit(new AbortController().signal)).rejects.toThrow('plan is closed');
        expect(() => node.noteOff(60, 768)).toThrow('plan is closed');
        port.receive('offline-fermenter-notes-admitted');
        await expect(pending).resolves.toBeUndefined();
        node.destroy();
    });

    it('drops captured notes when all notes are released before admission', async () => {
        const node = await createFermenterNode(new OfflineAudioContext(2, 48_000, 48_000));
        const port = node.workletNode.port as unknown as FakePort;
        port.receive('ready');
        await node.ready;
        node.noteOn(60, 100, 0);
        node.allNotesOff();
        node.noteOn(64, 100, 128);
        const admit = node.admitOfflineNotes;
        if (!admit) {
            throw new Error('Missing offline admission');
        }
        const pending = admit(new AbortController().signal);
        expect(port.postMessage).toHaveBeenLastCalledWith({
            type: 'admit-offline-fermenter-notes',
            notes: [{ type: 'noteOn', note: 64, velocity: 100, sampleFrame: 128, channel: undefined }],
        });
        port.receive('offline-fermenter-notes-admitted');
        await pending;
        node.destroy();
    });

    it.each(['abort', 'destroy', 'fault'] as const)('rejects pending admission on %s', async (cause) => {
        const node = await createFermenterNode(new OfflineAudioContext(2, 48_000, 48_000));
        const port = node.workletNode.port as unknown as FakePort;
        port.receive('ready');
        await node.ready;
        const admit = node.admitOfflineNotes;
        if (!admit) {
            throw new Error('Missing offline admission');
        }
        const controller = new AbortController();
        const pending = admit(controller.signal);
        const rejection = expect(pending).rejects.toThrow();
        if (cause === 'abort') {
            controller.abort(new Error('cancelled'));
        } else if (cause === 'destroy') {
            node.destroy();
        } else {
            port.receive('error');
        }
        await rejection;
        node.destroy();
        expect(() => node.noteOn(60, 100, 0)).not.toThrow();
        expect(() => node.noteOff(60, 128)).not.toThrow();
        expect(() =>
            node.noteExpression({ note: 60, channel: 0, bendSemitones: 1, pressure: 0.5, slide: 0, sampleFrame: 0 })
        ).not.toThrow();
    });
});
