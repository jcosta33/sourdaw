import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { LEGACY_MIDI_PROBABILITY_SEED, type MidiStoreState } from '#/modules/MIDI/stores';
import * as synthVoices from '#/modules/Synth/useCases';
import { type TransportState } from '#/modules/Transport/stores';

import { setAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { exportCancellationState } from '../offlineRender/exportCancellationState';
import { type OfflineRenderContext } from '../offlineRender/resolveRenderContext';
import { renderOffline } from '../renderOffline';
import { builtinSynthVoice } from '../scheduling/builtinSynthVoice';

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

const SAMPLE_RATE = 48_000;

const emptyMidi: NonNullable<MidiStoreState> = {
    probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

const mocks = vi.hoisted(() => ({
    sidechainStore: { value: { routes: [] as Array<Record<string, unknown>> } },
    resolveRenderContext: vi.fn(),
    captureOfflineRenderRuntimeInput: vi.fn(),
    creators: {
        levain: vi.fn(),
    },
}));

vi.mock('#/modules/Routing/stores', () => ({
    isSavedClapDetectorRoute: () => false,
    isSavedVst3DetectorRoute: () => false,
    clapAuxReturnKey: () => 'null',
    sidechainStore: mocks.sidechainStore,
    getClapAuxReturns: () => [],
    readPersistedClapAuxReturn: () => undefined,
    readClapAuxReturn: () => null,
    readClapAuxReturnWitness: vi.fn(() => undefined),
}));
vi.mock('../offlineRender/resolveRenderContext', () => ({ resolveRenderContext: mocks.resolveRenderContext }));
vi.mock('../offlineRender/captureOfflineRenderRuntimeInput', () => ({
    captureOfflineRenderRuntimeInput: mocks.captureOfflineRenderRuntimeInput,
}));
vi.mock('../../engine/LevainNode', () => ({
    isLevainDevice: (t: string) => t === 'levain',
    createLevainNode: mocks.creators.levain,
}));

/**
 * Render-level cancellation across instrument preparation. `createOfflineTrackStrip`
 * is NOT mocked: the real strip builder runs the real `buildDeviceChain`, and only
 * the WASM node construction is faked — so the real preparation wiring holds end
 * to end from `renderOffline` through the backend command to `runOfflineInstrumentSetup`.
 */
class FakeOfflineContext {
    static latest: FakeOfflineContext | null = null;

    destination = {};
    audioWorklet = { addModule: vi.fn<() => Promise<void>>(() => Promise.resolve()) };
    sampleRate = SAMPLE_RATE;
    length = 0;

    constructor(
        public readonly channels: number,
        public frameCount: number
    ) {
        FakeOfflineContext.latest = this;
    }

    createGain(): unknown {
        return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    }

    createStereoPanner(): unknown {
        return { pan: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
    }

    startRendering(): Promise<AudioBuffer> {
        return Promise.resolve({
            duration: this.frameCount / SAMPLE_RATE,
            length: this.frameCount,
        } as AudioBuffer);
    }
}

class FakeAudioWorkletNode {
    public readonly port = { postMessage: vi.fn() } as unknown as MessagePort;
    public readonly connect = vi.fn();
    public readonly disconnect = vi.fn();
    constructor(public readonly numberOfInputs: number) {}
}

function makeLevainTrack(): Track {
    return {
        id: 'track-1',
        name: 'Levain track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#00ff00',
        clips: [],
        devices: [{ id: 'levain-1', name: 'levain', type: 'levain', bypassed: false, parameterValues: {} }],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function makeContext(): OfflineRenderContext {
    return {
        tracks: { tracks: [makeLevainTrack()] } as unknown as TrackStoreState,
        midi: emptyMidi,
        transport: { masterGain: 50 } as TransportState,
        defaultTempo: 120,
        changes: [],
        startBeat: 0,
        durationSeconds: 2,
        regionEndSeconds: 2,
        tailSeconds: 0,
        projectMidiEvents: ({ events }) => events,
        selectMidiEventProbability: () => true,
        projectChordPitch: ({ pitch }) => pitch,
        projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => ({
            startSamples: startPpq * sampleRate,
            endSamples: endPpq * sampleRate,
            durationSamples: (endPpq - startPpq) * sampleRate,
            startSeconds: startPpq,
            endSeconds: endPpq,
            durationSeconds: endPpq - startPpq,
        }),
        processYeastMidi: null,
        resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
        evaluateAutomationValue: null,
    };
}

describe('renderOffline — cancelling during offline instrument setup (#4440)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        exportCancellationState.cancelFlag = false;
        exportCancellationState.renderLock = null;
        exportCancellationState.controller = new AbortController();
        FakeOfflineContext.latest = null;
        vi.stubGlobal('OfflineAudioContext', FakeOfflineContext);
        vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
        mocks.sidechainStore.value.routes = [];
        mocks.resolveRenderContext.mockReturnValue(makeContext());
        // Capture reads runtime inputs (calibration, loaded instances) per
        // device; an empty runtime keeps the mixdown on the plain
        // captured-setup path this spec drives.
        mocks.captureOfflineRenderRuntimeInput.mockReturnValue({
            calibrationByDevice: new Map(),
            soloMode: 'sip',
            loadedExternalInstanceIds: [],
        });
        mocks.creators.levain.mockResolvedValue({
            workletNode: new FakeAudioWorkletNode(0),
            ready: Promise.resolve({}),
            noteOn: vi.fn(),
            noteOff: vi.fn(),
        });
    });

    afterEach(() => {
        exportCancellationState.cancelFlag = false;
        vi.unstubAllGlobals();
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    it('reports a failed Levain setup through the export warning', async () => {
        const onWarning = vi.fn();
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: () => () => Promise.reject(new Error('sample unavailable')),
        });

        const rendered = await renderOffline({ durationBeats: 4, sampleRate: SAMPLE_RATE, onWarning });

        expect(rendered).toBeTypeOf('object');
        expect(onWarning).toHaveBeenCalledTimes(1);
        expect(onWarning).toHaveBeenCalledWith(expect.stringMatching(/Levain track.*levain.*sample unavailable/));
    });

    it('does not warn for a healthy Levain setup', async () => {
        const onWarning = vi.fn();
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument: () => () => Promise.resolve(),
        });

        const rendered = await renderOffline({ durationBeats: 4, sampleRate: SAMPLE_RATE, onWarning });

        expect(rendered).toBeTypeOf('object');
        expect(onWarning).not.toHaveBeenCalled();
    });

    it('aborts a pending instrument setup at cancellation, releases the lock, and never reports success', async () => {
        let setupSignal: AbortSignal | undefined;
        const settleSetups: Array<(value: void) => void> = [];
        // The mixdown path drives each instrument through the captured setup the
        // capture returns, not the sink's live prepareOfflineInstrument — so the
        // controllable pending setup rides the capture seam, exercising the same
        // chain wiring end to end.
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            captureOfflineInstrument:
                () =>
                ({ signal }: { port: MessagePort; signal?: AbortSignal }) =>
                    new Promise<void>((resolve, reject) => {
                        setupSignal = signal;
                        settleSetups.push(resolve);
                        signal?.addEventListener('abort', () => {
                            reject(new Error('The operation was aborted'));
                        });
                    }),
        });

        const rendering = renderOffline({ durationBeats: 4, sampleRate: SAMPLE_RATE });

        // Drive the render until the instrument setup is genuinely in flight
        // through the real backend command, strip builder and chain build.
        for (let attempt = 0; attempt < 200 && setupSignal === undefined; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(setupSignal).toBeDefined();
        expect(setupSignal?.aborted).toBe(false);

        const { cancelExport } = await import('../offlineRender/exportCancellation');
        // The bound is the discriminator: without the threading, the same
        // assertions would all pass at the 30-second deadline instead of at
        // Cancel, and the render would unwind only after that wait.
        const cancelledAt = Date.now();
        cancelExport();

        await expect(rendering).rejects.toThrow('Export cancelled');
        expect(Date.now() - cancelledAt).toBeLessThan(5_000);
        // The fetch-side signal aborted at the moment of cancellation — the
        // 30-second deadline was nowhere near firing.
        expect(setupSignal?.aborted).toBe(true);
        // The render lock released with the unwind and the cancel state reset:
        // a second export not only starts, it completes — nothing the first
        // render left behind (lock, flag, aborted scope) blocks it.
        const second = renderOffline({ durationBeats: 4, sampleRate: SAMPLE_RATE });
        for (let attempt = 0; attempt < 200 && settleSetups.length < 2; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(settleSetups.length).toBeGreaterThanOrEqual(2);
        settleSetups[1]?.();
        await expect(second).resolves.toBeTypeOf('object');
        void FakeOfflineContext.latest;
    });
});
