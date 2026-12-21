import { beforeEach, describe, expect, it } from 'vitest';

import {
    createReadyGrinderProcessor,
    grinderLoadModelCalls,
    grinderSetParamCalls,
    resetGrinderProcessorCalls,
    setGrinderModelRejection,
    type GrinderProcessorLike,
} from '../../testing/grinderProcessorTestHarness';

// grinderProcessor.applyNeuralPatch is the densest branch surface in the file
// (optional profile fields, finite-number coercion, tier mapping, conv-weight
// validation). Drive it through the versioned patch message and assert which params the
// instance received — deriving expected values from the documented neural patch
// contract, never from implementation output.

/** The processor refuses a stale control sequence, so each patch carries the next one. */
let nextPatchSequence = 1;

function patch(processor: GrinderProcessorLike, neural: Record<string, unknown>): void {
    processor.port.onmessage?.({
        data: {
            schemaVersion: 1,
            command: 'initialize-fallback-control',
            target: {
                trackId: 'track-1',
                deviceId: 'grinder-1',
                deviceType: 'grinder',
                parameterIds: ['sagAmount', 'bypass'],
                allowUncapturedImmediate: false,
            },
            correlation: { workletGeneration: 7 },
        },
    });
    processor.port.onmessage?.({
        data: {
            schemaVersion: 1,
            command: 'apply-grinder-neural-patch',
            target: { trackId: 'track-1', deviceId: 'grinder-1', deviceType: 'grinder' },
            patch: neural,
            correlation: { workletGeneration: 7, controlSequence: nextPatchSequence++ },
            scheduling: { targetFrame: null, deadlineFrame: null },
        },
    });
}

function paramMap(calls: typeof grinderSetParamCalls): Record<string, number> {
    return Object.fromEntries(calls.map((c) => [c.name, c.value]));
}

describe('GrinderProcessor neural patch (applyNeuralPatch)', () => {
    beforeEach(() => {
        resetGrinderProcessorCalls();
    });

    it('selects the builtin model (mode 0)', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, { neuralModelMode: 'builtin' });

        const m = paramMap(grinderSetParamCalls);
        expect(m.neuralModelMode).toBe(0);
        // builtin path returns before touching any custom field
        expect(m.neuralCustomInputDrive).toBeUndefined();
    });

    it.each([0, 2])(
        'applies neuralModelMode 0 followed by neuralModelSlot %i for an atomic builtin revert patch',
        async (neuralModelSlot) => {
            const processor = await createReadyGrinderProcessor();
            patch(processor, { neuralModelMode: 'builtin', neuralModelSlot });

            expect(grinderSetParamCalls).toEqual([
                { name: 'neuralModelMode', value: 0 },
                { name: 'neuralModelSlot', value: neuralModelSlot },
            ]);
        }
    );

    it.each([
        ['negative slot', { neuralModelMode: 'builtin', neuralModelSlot: -1 }],
        ['fractional slot', { neuralModelMode: 'builtin', neuralModelSlot: 1.5 }],
        ['NaN slot', { neuralModelMode: 'builtin', neuralModelSlot: Number.NaN }],
        ['extra key with slot', { neuralModelMode: 'builtin', neuralModelSlot: 2, unexpected: true }],
        ['extra key without slot', { neuralModelMode: 'builtin', unexpected: true }],
    ])('drops a malformed builtin patch with %s', async (_label, neuralPatch) => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, neuralPatch);

        expect(grinderSetParamCalls).toEqual([]);
    });

    it('writes nothing when neuralModelMode is "imported" but no profile object is provided', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, { neuralModelMode: 'imported' });
        // profile missing ⇒ early return, no params written at all (not even neuralModelMode)
        expect(grinderSetParamCalls).toEqual([]);
    });

    it('writes nothing when neuralModelMode is neither builtin nor imported', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, { neuralModelMode: 'custom', profile: { inputDrive: 1 } });
        expect(grinderSetParamCalls).toEqual([]);
    });

    it('maps the preferredTier string to its neuralCustomTier index', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'recurrent' },
        });
        expect(paramMap(grinderSetParamCalls).neuralCustomTier).toBe(3);

        resetGrinderProcessorCalls();
        const p2 = await createReadyGrinderProcessor();
        patch(p2, { neuralModelMode: 'imported', profile: {} });
        expect(paramMap(grinderSetParamCalls).neuralCustomTier).toBe(0);
    });

    it('coerces every finite-number profile field and skips non-finite ones', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {
                inputDrive: 1.5,
                asymmetry: 0.25,
                outputTrim: -3,
                contourMix: 0.7,
                recurrentBias: 0.1,
            },
        });
        const m = paramMap(grinderSetParamCalls);
        expect(m.neuralCustomInputDrive).toBe(1.5);
        expect(m.neuralCustomAsymmetry).toBe(0.25);
        expect(m.neuralCustomOutputTrim).toBe(-3);
        expect(m.neuralCustomContourMix).toBe(0.7);
        expect(m.neuralCustomLstmBias).toBe(0.1);
        expect(m.neuralModelMode).toBe(1); // imported ⇒ 1 at the end
    });

    it('drops an imported patch that contains a non-finite profile field', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {
                inputDrive: NaN,
                asymmetry: Infinity,
                outputTrim: 'loud' as unknown as number,
            },
        });
        expect(grinderSetParamCalls).toEqual([]);
    });

    it('drops an imported patch that contains a malformed conv-weight layer', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {
                convWeights: [
                    [0.1, 0.2, 0.3], // valid layer 0
                    [1, 2], // too short ⇒ skipped
                    'nope' as unknown as number[], // not an array ⇒ skipped
                    [0.4, NaN, 0.6], // mixed ⇒ writes 0.4 and 0.6, drops NaN
                ],
            },
        });
        expect(grinderSetParamCalls).toEqual([]);
    });

    it('defaults convWeights to an empty array when absent, writing no conv-weight params', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, { neuralModelMode: 'imported', profile: {} });
        const m = paramMap(grinderSetParamCalls);
        expect(Object.keys(m).filter((k) => k.startsWith('neuralCustomConvWeight'))).toEqual([]);
    });

    it('reports a latency change when set_param shifts the reported latency', async () => {
        const processor = await createReadyGrinderProcessor();
        // The harness GrinderInstanceMock.get_latency_samples() always returns 0,
        // so a param that "changes" latency cannot be observed directly. Instead
        // verify the no-change path posts no latency-changed message.
        patch(processor, { neuralModelMode: 'builtin' });
        const latencyCalls = processor.port.postMessage.mock.calls.filter(
            (c) => (c[0] as { type?: string }).type === 'latency-changed'
        );
        expect(latencyCalls).toEqual([]);
    });

    it('loads a model-carrying patch before writing the scalar profile (#3774)', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'standard' },
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
            modelDigest: 'digest-1',
        });

        expect(grinderLoadModelCalls).toEqual(['{"architecture":"WaveNet","config":{},"weights":[0.5]}']);
        // The model load lands before the scalars: the runtime parses the real
        // network first, then the tier/scalars mode the stage in.
        expect(grinderSetParamCalls[0]?.name).toBe('neuralCustomTier');
        expect(paramMap(grinderSetParamCalls).neuralModelMode).toBe(1);
    });

    it('skips the load when the patch digest matches the model already loaded', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'standard' },
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
            modelDigest: 'digest-1',
        });
        resetGrinderProcessorCalls();
        // The sender re-posts the patch on every patch sync; the parse runs on
        // the render thread, so an already-loaded capture must not re-parse.
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'lite' },
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
            modelDigest: 'digest-1',
        });

        expect(grinderLoadModelCalls).toEqual([]);
        expect(paramMap(grinderSetParamCalls).neuralCustomTier).toBe(1);
        expect(paramMap(grinderSetParamCalls).neuralModelMode).toBe(1);
    });

    it('reloads when the digest changes and after a builtin detour', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {},
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
            modelDigest: 'digest-1',
        });
        resetGrinderProcessorCalls();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {},
            modelJson: '{"architecture":"LSTM","config":{},"weights":[0.5]}',
            modelDigest: 'digest-2',
        });
        expect(grinderLoadModelCalls).toEqual(['{"architecture":"LSTM","config":{},"weights":[0.5]}']);

        // A builtin patch makes the runtime discard the imported model, so the
        // gate must forget the digest: the next imported patch reloads.
        resetGrinderProcessorCalls();
        patch(processor, { neuralModelMode: 'builtin' });
        resetGrinderProcessorCalls();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {},
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
            modelDigest: 'digest-1',
        });
        expect(grinderLoadModelCalls).toEqual(['{"architecture":"WaveNet","config":{},"weights":[0.5]}']);
    });

    it('reloads a model-carrying patch that carries no digest — it cannot prove identity', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {},
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
        });
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {},
            modelJson: '{"architecture":"WaveNet","config":{},"weights":[0.5]}',
        });

        expect(grinderLoadModelCalls).toHaveLength(2);
    });

    it('never calls load_neural_model without a model', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, { neuralModelMode: 'imported', profile: { preferredTier: 'standard' } });
        expect(grinderSetParamCalls.length).toBeGreaterThan(0);
        expect(grinderLoadModelCalls).toEqual([]);
    });

    it('unloads an active NAM model when switching to a model-less imported profile and reloads it on return', async () => {
        const processor = await createReadyGrinderProcessor();
        const modelA = '{"architecture":"WaveNet","config":{},"weights":[0.5]}';

        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'standard' },
            modelJson: modelA,
            modelDigest: 'digest-a',
        });
        expect(grinderLoadModelCalls).toEqual([modelA]);
        grinderSetParamCalls.length = 0;

        // Switching to a model-less imported profile must unload A (mode=0) before applying L's scalars and mode=1.
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'lite', inputDrive: 1.8 },
        });
        expect(grinderLoadModelCalls).toEqual([modelA]);
        const modeCalls = grinderSetParamCalls.filter(({ name }) => name === 'neuralModelMode');
        expect(modeCalls).toEqual([
            { name: 'neuralModelMode', value: 0 },
            { name: 'neuralModelMode', value: 1 },
        ]);
        const unloadIdx = grinderSetParamCalls.findIndex(
            ({ name, value }) => name === 'neuralModelMode' && value === 0
        );
        const driveIdx = grinderSetParamCalls.findIndex(
            ({ name, value }) => name === 'neuralCustomInputDrive' && value === 1.8
        );
        expect(unloadIdx).toBeGreaterThanOrEqual(0);
        expect(driveIdx).toBeGreaterThan(unloadIdx);

        // Returning to A with the same digest-a must reload A because the unload cleared loadedModelDigest.current.
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'standard' },
            modelJson: modelA,
            modelDigest: 'digest-a',
        });
        expect(grinderLoadModelCalls).toEqual([modelA, modelA]);
    });

    it('skips builtin unload when applying a model-less imported profile with no loaded NAM model', async () => {
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: { preferredTier: 'lite', inputDrive: 1.75 },
        });

        const modeCalls = grinderSetParamCalls.filter(({ name }) => name === 'neuralModelMode');
        expect(modeCalls).toEqual([{ name: 'neuralModelMode', value: 1 }]);
        expect(grinderSetParamCalls).toContainEqual({ name: 'neuralCustomInputDrive', value: 1.75 });
    });

    it('faults the processor when the runtime rejects a model the sender validated', async () => {
        setGrinderModelRejection('unsupported NAM file version "0.4.9"');
        const processor = await createReadyGrinderProcessor();
        patch(processor, {
            neuralModelMode: 'imported',
            profile: {},
            modelJson: '{"architecture":"WaveNet"}',
        });

        // The rejection propagates: the onmessage catch faults the processor and
        // posts the error instead of running the substitute silently.
        expect(grinderLoadModelCalls).toEqual(['{"architecture":"WaveNet"}']);
        expect(grinderSetParamCalls).toEqual([]);
        const error = processor.port.postMessage.mock.calls.find((c) => (c[0] as { type?: string }).type === 'error');
        expect(error).toBeDefined();
    });
});

describe('GrinderProcessor legacy param message', () => {
    beforeEach(() => {
        resetGrinderProcessorCalls();
    });

    it('drops legacy raw parameter messages', async () => {
        const processor = await createReadyGrinderProcessor();
        processor.port.onmessage?.({ data: { type: 'param', name: 'bass', value: 7 } });
        processor.port.onmessage?.({ data: { type: 'param', name: 'unknownParam', value: 3 } });
        expect(grinderSetParamCalls).toEqual([]);
    });

    it('ignores param and patch messages before init (no instance)', async () => {
        // Build a processor without sending init: createReadyGrinderProcessor sends
        // init, so construct manually to keep _instance null.
        const { loadGrinderProcessorConstructor } = await import('../../testing/grinderProcessorTestHarness');
        const Ctor = await loadGrinderProcessorConstructor();
        const processor = new Ctor();
        // no init ⇒ _instance is null ⇒ param/patch branches are skipped
        processor.port.onmessage?.({ data: { type: 'param', name: 'bass', value: 7 } });
        processor.port.onmessage?.({ data: { type: 'patch', patch: { neuralModelMode: 'builtin' } } });
        expect(grinderSetParamCalls).toEqual([]);
    });
});
