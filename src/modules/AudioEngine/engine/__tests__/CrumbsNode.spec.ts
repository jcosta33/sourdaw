import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ensureWorkletRegistered, fetchWasmModule } from '#/infra/audioWorklet/workletInitShared';

import { createCrumbsNode, isCrumbsDevice } from '../CrumbsNode';

// Mock the worklet-init helpers so createCrumbsNode resolves without a real
// AudioContext / worklet module / WASM fetch.
vi.mock('#/infra/audioWorklet/workletInitShared', () => ({
    ensureWorkletRegistered: vi.fn().mockResolvedValue(undefined),
    fetchWasmModule: vi.fn().mockResolvedValue({
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        commit: vi.fn(),
        release: vi.fn(),
    }),
    createReadyHandshake: vi.fn(() => ({
        promise: Promise.resolve({}),
        onMessage: () => 'other' as const,
        isSettled: () => true,
    })),
}));

vi.mock('../../worklets/crumbsProcessor.ts?worker&url', () => ({ default: 'crumbs-processor-url' }));

describe('isCrumbsDevice', () => {
    // Matched exactly, not by prefix: the offline registry's `builtin-` WebAudio
    // arm keeps every other `builtin-*` id, and a prefix match here would steal
    // them all into the native arm.
    it('claims only the Crumbs catalog id', () => {
        expect(isCrumbsDevice('builtin-crumbs')).toBe(true);
        expect(isCrumbsDevice('builtin-filter')).toBe(false);
        expect(isCrumbsDevice('crumbs')).toBe(false);
    });
});

describe('createCrumbsNode', () => {
    let postMessage: ReturnType<typeof vi.fn>;
    let workletOptions: AudioWorkletNodeOptions | undefined;

    beforeEach(() => {
        postMessage = vi.fn();
        workletOptions = undefined;

        class FakeWorkletNode {
            constructor(_context: unknown, _processorName: string, options?: AudioWorkletNodeOptions) {
                workletOptions = options;
            }
            port = { postMessage, onmessage: null, close: vi.fn() };
            connect = vi.fn();
            disconnect = vi.fn();
        }
        vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    function makeCtx() {
        class FakeAudioContext {
            state = 'running';
            resume = vi.fn().mockResolvedValue(undefined);
        }
        vi.stubGlobal('AudioContext', FakeAudioContext);
        return new FakeAudioContext() as unknown as BaseAudioContext;
    }

    function messagesOfType(type: string): Record<string, unknown>[] {
        return postMessage.mock.calls
            .map(([message]) => message as Record<string, unknown>)
            .filter((message) => message.type === type);
    }

    /**
     * The slot order this node reads its arguments in.
     *
     * `scheduleMidiNotes` calls `crumbsControls.noteOn(pitch, velocity,
     * sampleFrame, channel)` straight through to this function — no adapter in
     * between, unlike the offline chain, which goes through `bindMelodicNotes`.
     *
     * Toaster's pad order (`pad, velocity, midiNote?, sampleFrame?`) is not
     * this order: it reads slot 4 as the frame. All four parameters are
     * `number`, so the two signatures are mutually assignable and type checking
     * is silent, and offline binding substitutes a stub for this whole
     * function; nothing else catches the difference.
     */
    it('reads the sample frame from slot 3, not the pad-ordered slot 4', async () => {
        const node = await createCrumbsNode(makeCtx());

        node.noteOn(62, 96, 480, 3);

        expect(messagesOfType('noteOn')).toEqual([
            { type: 'noteOn', note: 62, velocity: 96, sampleFrame: 480, channel: 3 },
        ]);
    });

    it('releases at the frame it is given', async () => {
        const node = await createCrumbsNode(makeCtx());

        node.noteOff(62, 960);

        expect(messagesOfType('noteOff')).toEqual([{ type: 'noteOff', note: 62, sampleFrame: 960 }]);
    });

    it('sends the channel and source voice identity when a live voice owns the note', async () => {
        const node = await createCrumbsNode(makeCtx());

        node.noteOn(62, 96, 480, { channel: 3, voiceId: 41 });
        node.noteOff(62, 960, 3, 41);

        expect(messagesOfType('noteOn')).toEqual([
            { type: 'noteOn', note: 62, velocity: 96, sampleFrame: 480, channel: 3, voiceId: 41 },
        ]);
        expect(messagesOfType('noteOff')).toEqual([
            { type: 'noteOff', note: 62, sampleFrame: 960, channel: 3, voiceId: 41 },
        ]);
    });

    // Bypass gates new notes but not releases, so a voice held when bypass
    // engaged still gets its note-off and does not hang.
    it('drops note-ons while bypassed but still forwards note-offs', async () => {
        const node = await createCrumbsNode(makeCtx());

        node.setBypass(true);
        node.noteOn(60, 100, 0);
        node.noteOff(60, 480);

        expect(messagesOfType('noteOn')).toEqual([]);
        expect(messagesOfType('noteOff')).toEqual([{ type: 'noteOff', note: 60, sampleFrame: 480 }]);
    });

    it('binds a pad audition release to the port that accepted its attack', async () => {
        const original = await createCrumbsNode(makeCtx());
        const originalPort = postMessage;
        const release = original.startPadAudition(60, 100);
        expect(release).toBeTypeOf('function');
        expect(originalPort).toHaveBeenLastCalledWith({
            type: 'padAuditionOn',
            note: 60,
            velocity: 100,
            auditionId: 1,
        });

        postMessage = vi.fn();
        const replacement = await createCrumbsNode(makeCtx());
        const releaseReplacement = replacement.startPadAudition(60, 100);
        expect(releaseReplacement).toBeTypeOf('function');

        original.setBypass(true);
        expect(original.startPadAudition(60, 100)).toBeUndefined();
        release?.();
        release?.();

        expect(originalPort.mock.calls).toContainEqual([{ type: 'padAuditionOff', auditionId: 1 }]);
        expect(originalPort.mock.calls.filter(([message]) => message.type === 'padAuditionOff')).toHaveLength(1);
        expect(messagesOfType('padAuditionOff')).toEqual([]);

        replacement.destroy();
        releaseReplacement?.();
        expect(messagesOfType('padAuditionOff')).toEqual([]);
    });

    // A non-finite parameter would reach `set_param` and poison the engine's
    // smoother for the rest of the render.
    it('refuses a non-finite parameter value rather than forwarding it', async () => {
        const node = await createCrumbsNode(makeCtx());

        node.setParam('masterGain', Number.NaN);
        node.setParam('masterGain', 0.5);

        expect(messagesOfType('param')).toEqual([{ type: 'param', name: 'masterGain', value: 0.5 }]);
    });

    // Which sample a device plays is project state. Loading one here would make
    // the node disagree with the project the moment it was constructed.
    it('loads no sample of its own on construction', async () => {
        await createCrumbsNode(makeCtx());

        expect(messagesOfType('loadSample')).toEqual([]);
    });

    it('passes the compiled module in processor options and posts an empty init message', async () => {
        await createCrumbsNode(makeCtx());

        expect(workletOptions?.processorOptions?.wasmModule).toBeInstanceOf(WebAssembly.Module);
        expect(messagesOfType('init')).toEqual([{ type: 'init' }]);
    });

    it('terminates the processor generation before closing its port', async () => {
        const node = await createCrumbsNode(makeCtx());

        node.destroy();

        expect(messagesOfType('dispose')).toEqual([{ type: 'dispose' }]);
        expect(node.workletNode.port.close).toHaveBeenCalledOnce();
    });

    it('abandons registration without fetching or constructing after cancellation', async () => {
        let resolveRegistration: () => void = () => {};
        const registration = new Promise<void>((resolve) => {
            resolveRegistration = resolve;
        });
        vi.mocked(ensureWorkletRegistered).mockReturnValueOnce(registration);
        const controller = new AbortController();

        const creating = createCrumbsNode(makeCtx(), undefined, undefined, controller.signal);
        controller.abort();
        resolveRegistration();

        await expect(creating).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchWasmModule).not.toHaveBeenCalled();
        expect(workletOptions).toBeUndefined();
    });
});
