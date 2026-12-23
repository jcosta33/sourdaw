/**
 * Soloing a track must be audible: every strip it plays through stays open, on
 * the live graph and on the export graph alike. Measured in samples.
 *
 * Both legs run the production paths on the model in `nullTestRenderHarness`:
 *
 *   live     real `TrackNode` strips wired by `setOutput`, gated by what the
 *            real solo rule (`deriveEffectiveAudibility`) says about the tracks.
 *   export   real `renderOffline`: the mix plan, the audibility derivation, the
 *            strip build and the routing. Only clip material is replaced.
 *
 * The strips carry no devices, so the harness's degraded-device guards have
 * nothing to refuse. The signal guard is owed and paid: every comparison pins a
 * non-silent signal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    defaultSoloModeState,
    deriveEffectiveAudibility,
    soloModeStore,
    type Track,
} from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { isFaustModule as matchesFaustModule } from '#/modules/PluginHost/useCases';

import { createEngineDeviceCollaborators } from '../../../repositories/webAudioEngine/createEngineDeviceCollaborators';
import { importWorkletProcessor } from '../../../testing/importWorkletProcessor';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { engineDeviceCollaborators } from '../../engineDeviceCollaborators';

import {
    createNullTestRenderHarness,
    nullTest,
    type HarnessRenderContext,
    type RenderedBuffer,
} from './nullTestRenderHarness';

const SAMPLE_RATE = 48_000;
const DURATION_SECONDS = 0.25;
const FRAMES = SAMPLE_RATE * DURATION_SECONDS;
/** The live/offline null budget (`liveOfflineNullTest.spec.ts`). */
const RESIDUAL_BUDGET_DBFS = -90;

/** Each source sounds its own frequency, so one leaking into another's render shows. */
const SOURCE_FREQUENCIES: Readonly<Record<string, number>> = { first: 220, second: 551, unrelated: 1307 };

const offlineMocks = vi.hoisted(() => ({
    resolveRenderContext: vi.fn(),
    scheduleTrackClips: vi.fn(),
}));

vi.mock('../resolveRenderContext', () => ({ resolveRenderContext: offlineMocks.resolveRenderContext }));
vi.mock('../scheduleTrackClips', () => ({ scheduleTrackClips: offlineMocks.scheduleTrackClips }));

const harness = createNullTestRenderHarness();
harness.installWorkletGlobals({ sampleRate: SAMPLE_RATE });
vi.stubGlobal('AudioWorkletNode', harness.AudioWorkletNode);
vi.stubGlobal('OfflineAudioContext', harness.OfflineAudioContext);
await importWorkletProcessor('metering-processor');

const { TrackNode } = await import('../../../engine/TrackNode');
const { createDeviceReadinessDiagnostics } = await import('../../../engine/deviceReadinessDiagnostics');
const { renderOffline } = await import('../../renderOffline');

function signalFor(trackId: string): { left: Float32Array; right: Float32Array } | null {
    const frequency = SOURCE_FREQUENCIES[trackId];
    if (frequency === undefined) {
        return null;
    }
    const samples = Float32Array.from(
        { length: FRAMES },
        (_, frame) => 0.25 * Math.sin((2 * Math.PI * frequency * frame) / SAMPLE_RATE)
    );
    return { left: samples, right: samples };
}

function feed(context: HarnessRenderContext, trackId: string, destination: unknown): void {
    const signal = signalFor(trackId);
    if (signal) {
        context.createSignalSource(signal).connect(destination);
    }
}

function track(id: string, over: Partial<Track> = {}): Track {
    return {
        ...createTrack({ id, name: id, kind: 'audio', withoutDefaultDevice: true }),
        gain: 1,
        soloSafe: false,
        ...over,
    };
}

/** first + second -> group -> final -> master, and `unrelated` straight to master. */
const source = (id: string, over: Partial<Track> = {}) => track(id, { outputId: 'group', ...over });
const groupBus = (over: Partial<Track> = {}) => track('group', { kind: 'bus', outputId: 'final', ...over });
const finalBus = (over: Partial<Track> = {}) => track('final', { kind: 'bus', ...over });
const unrelated = () => track('unrelated');

const fullSession = ({ soloed }: { soloed: string | null }): Track[] =>
    [source('first'), source('second'), groupBus(), finalBus(), unrelated()].map((entry) => ({
        ...entry,
        soloed: entry.id === soloed,
    }));

const onlyFirstSession = (): Track[] => [source('first'), groupBus(), finalBus()];
const bothSourcesSession = (): Track[] => [source('first'), source('second'), groupBus(), finalBus()];

/** Live strips for `tracks`, taken through each gate state in turn before rendering. */
async function renderLive(tracks: Track[], ...earlierStates: Track[][]): Promise<RenderedBuffer> {
    const context = new harness.OfflineAudioContext(2, FRAMES, SAMPLE_RATE);
    const master = context.createGain() as { gain: { value: number }; connect: (to: unknown) => unknown };
    master.gain.value = 0.8;
    master.connect(context.destination);

    const slot = createEngineDeviceCollaborators(matchesFaustModule);
    slot.setUseCaseCollaborators(engineDeviceCollaborators);
    const nodes = new Map<string, InstanceType<typeof TrackNode>>();
    const stripInput = (id: string) => nodes.get(id)?.strip.gainNode;
    for (const entry of tracks) {
        nodes.set(
            entry.id,
            new TrackNode(entry.id, {
                context: context as unknown as AudioContext,
                masterGainNode: master as unknown as GainNode,
                getBusGainNode: stripInput,
                getTrackGainNode: stripInput,
                getSendsForTrack: () => [],
                pendingDevicePromises: new Set<Promise<unknown>>(),
                readinessDiagnostics: createDeviceReadinessDiagnostics(),
                collaborators: slot.collaborators,
            })
        );
    }

    for (const entry of tracks) {
        const node = nodes.get(entry.id)!;
        node.setGain(entry.gain);
        node.setPan(entry.pan);
        node.setOutput(entry.outputId);
        feed(context, entry.id, node.strip.gainNode);
    }

    for (const state of [...earlierStates, tracks]) {
        const { audibleByTrackId, soloGatedByTrackId } = deriveEffectiveAudibility({
            tracks: state,
            soloMode: 'sip',
            stripTrackIds: new Set(state.map((entry) => entry.id)),
        });
        for (const [id, node] of nodes) {
            node.setMute(!audibleByTrackId.get(id));
            node.setSoloGate(soloGatedByTrackId.get(id) ?? false);
        }
    }

    return context.startRendering();
}

async function renderExport(tracks: Track[]): Promise<RenderedBuffer> {
    offlineMocks.resolveRenderContext.mockReturnValue({
        tracks: { tracks },
        midi: {},
        transport: null,
        defaultTempo: 120,
        changes: [],
        durationSeconds: DURATION_SECONDS,
        projectMidiEvents: vi.fn(),
        selectMidiEventProbability: vi.fn(() => true),
        projectChordPitch: ({ pitch }: { pitch: number }) => pitch,
        projectPpqEndpoints: vi.fn(),
        resolveTempoAtBeat: ({ defaultTempo }: { defaultTempo: number }) => defaultTempo,
        processYeastMidi: vi.fn(),
    });
    offlineMocks.scheduleTrackClips.mockImplementation(
        (args: { offlineCtx: HarnessRenderContext; track: Track; trackInputNode: unknown }) => {
            feed(args.offlineCtx, args.track.id, args.trackInputNode);
            return Promise.resolve();
        }
    );
    return renderOffline({ durationBeats: DURATION_SECONDS * 2, sampleRate: SAMPLE_RATE });
}

function compareAudio(actual: RenderedBuffer, expected: RenderedBuffer): ReturnType<typeof nullTest> {
    return nullTest({ a: expected, b: actual });
}

describe.each([
    ['live graph', renderLive],
    ['export graph', renderExport],
])('solo through a downstream bus path: %s', (_leg, render) => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        soloModeStore.set(defaultSoloModeState);
    });

    it('renders a soloed source exactly as a session holding only that source', async () => {
        const soloed = await render(fullSession({ soloed: 'first' }));

        const result = compareAudio(soloed, await render(onlyFirstSession()));

        expect(result.signalPeakDbfs).toBeGreaterThan(-40);
        expect(result.residualPeakDbfs).toBeLessThanOrEqual(RESIDUAL_BUDGET_DBFS);
    });

    it('still carries both sources when the final bus is soloed', async () => {
        const soloed = await render(fullSession({ soloed: 'final' }));

        const result = compareAudio(soloed, await render(bothSourcesSession()));

        expect(result.signalPeakDbfs).toBeGreaterThan(-40);
        expect(result.residualPeakDbfs).toBeLessThanOrEqual(RESIDUAL_BUDGET_DBFS);
    });
});

describe('solo through a downstream bus path: clearing the solo', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        soloModeStore.set(defaultSoloModeState);
    });

    it('returns the live strips to the never-soloed sound', async () => {
        const cleared = await renderLive(fullSession({ soloed: null }), fullSession({ soloed: 'first' }));

        const result = compareAudio(cleared, await renderLive(fullSession({ soloed: null })));

        expect(result.signalPeakDbfs).toBeGreaterThan(-40);
        expect(result.residualPeakDbfs).toBeLessThanOrEqual(RESIDUAL_BUDGET_DBFS);
    });

    it('returns the export to the never-soloed sound', async () => {
        const neverSoloed = await renderExport(fullSession({ soloed: null }));
        await renderExport(fullSession({ soloed: 'first' }));

        const result = compareAudio(await renderExport(fullSession({ soloed: null })), neverSoloed);

        expect(result.signalPeakDbfs).toBeGreaterThan(-40);
        expect(result.residualPeakDbfs).toBeLessThanOrEqual(RESIDUAL_BUDGET_DBFS);
    });
});
