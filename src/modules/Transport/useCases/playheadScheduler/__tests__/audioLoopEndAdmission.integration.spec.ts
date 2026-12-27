import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createMockAudioContext, createMockAudioNode, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { takeLaneStore, trackStore, type Clip } from '#/modules/Arrangement/stores';
import { createTrack, runtimeGraphTopology } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
    initEngineDeviceCollaborators,
    readAudioEngine,
    removeTrackStrip,
} from '#/modules/AudioEngine/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { transportStore } from '../../../stores/transportStore';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';

let setupComplete = false;

class SchedulerWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    generation = 0;
    sequence = 0;

    postMessage(message: { type: string; generation?: number }): void {
        if (message.type === 'start') {
            this.generation = message.generation ?? 0;
        }
    }

    deliver(): void {
        const received = performance.timeOrigin + performance.now();
        this.onmessage?.(
            new MessageEvent('message', {
                data: {
                    type: 'tick',
                    generation: this.generation,
                    sequence: ++this.sequence,
                    scheduledAtMs: received - 2,
                    sentAtMs: received,
                },
            })
        );
    }

    terminate(): void {}
}

function clip(id: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: 'seam-audio',
        name: id,
        type: 'audio',
        audioBufferId: id,
        startBeat,
        endBeat,
        audioOffsetSeconds: 0,
        stretchMode: 'off',
        stretchRatio: 1,
        loopEnabled: false,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#334455',
        locked: false,
        muted: false,
    };
}

describe('audio admission at an off-grid transport loop end', () => {
    const context = createMockAudioContext();
    const sources: ReturnType<typeof context.createBufferSource>[] = [];
    const workers: SchedulerWorker[] = [];
    // What `performance.now` reads during a case. The loop refill budgets itself on it,
    // so only the spec moves it and a slow machine cannot defer a window.
    let clockMs = 0;
    let firstSourceCostMs = 0;

    beforeAll(() => {
        context.currentTime = 8;
        context.createBufferSource.mockImplementation(() => {
            if (sources.length === 0) {
                clockMs += firstSourceCostMs;
            }
            const source = createMockAudioNode('buffer-source');
            sources.push(source);
            return source;
        });
        vi.stubGlobal('AudioContext', function ConstructionContext() {
            return context;
        });
        vi.stubGlobal(
            'AudioWorkletNode',
            class {
                constructor() {
                    return createMockAudioNode('audio-worklet');
                }
            }
        );
        // Stub AudioContext globals before registerDeviceEnginePorts constructs the engine.
        registerDeviceEnginePorts();
        fillActionDispatchRegisteredPorts();
        setupComplete = true;
    });

    beforeEach(() => {
        sources.length = 0;
        workers.length = 0;
        context.currentTime = 8;
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('audio loop-end admission');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        expect(readAudioEngine().context).toBe(context);
        vi.stubGlobal(
            'Worker',
            class extends SchedulerWorker {
                constructor() {
                    super();
                    workers.push(this);
                }
            }
        );
        configureRuntimeGraphProjectRevisionValidator((revision) => captureProjectRevision() === revision);
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        initEngineDeviceCollaborators();
        takeLaneStore.set({ lanes: [] });
        tempoMapStore.set({ changes: [] });
        clockMs = performance.now();
        firstSourceCostMs = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => clockMs);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        if (!setupComplete) {
            return;
        }
        await stopPlayback();
        disposePlayheadScheduler();
        removeTrackStrip('seam-audio');
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        transportStore.set(defaultTransportState);
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    afterAll(async () => {
        try {
            if (setupComplete) {
                await readAudioEngine().dispose();
            }
        } finally {
            vi.unstubAllGlobals();
        }
    });

    async function startBeforeLoopEnd() {
        const dying = MockAudioBuffer.create(1, 48_000, 48_000);
        const incoming = MockAudioBuffer.create(1, 24_000, 48_000);
        const excluded = MockAudioBuffer.create(1, 12_000, 48_000);
        cacheAudioBuffer({ bufferId: 'dying', buffer: dying });
        cacheAudioBuffer({ bufferId: 'incoming', buffer: incoming });
        cacheAudioBuffer({ bufferId: 'excluded', buffer: excluded });
        const track = createTrack({
            id: 'seam-audio',
            name: 'Seam audio',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    clips: [clip('excluded', 1.675, 1.8), clip('dying', 1.525, 1.575), clip('incoming', 0.125, 0.25)],
                },
            ],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        transportStore.set({
            ...defaultTransportState,
            tempo: 120,
            playheadPosition: 1.525,
            isLooping: true,
            loopStart: 0.125,
            loopEnd: 1.675,
            preRollEnabled: false,
        });
        flushAutomergeStorageWrites();
        const onRoll = vi.fn<(seconds: number, beat: number) => void>();

        await startPlayback(onRoll);
        return { dying, incoming, excluded, onRoll };
    }

    async function deliverTickAt(audioSeconds: number): Promise<void> {
        context.currentTime = audioSeconds;
        workers[0]!.deliver();
        expect(schedulerSession.tickInFlight).toBe(true);
        await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
    }

    it('excludes the loopEnd clip from the dying pass and starts loopStart once in the incoming pass', async () => {
        const { dying, incoming, excluded, onRoll } = await startBeforeLoopEnd();

        expect(transportStore.value?.isPlaying).toBe(true);
        expect(onRoll).toHaveBeenCalledExactlyOnceWith(8.1, 1.525);
        expect(sources).toHaveLength(2);
        expect(sources[0]?.buffer).toBe(dying);
        expect(sources[1]?.buffer).toBe(incoming);
        expect(sources.map((source) => source.buffer)).not.toContain(excluded);
        expect(sources.map((source) => source.start.mock.calls.length)).toEqual([1, 1]);
        // 8.1 s is frame388800; the remaining0.15beat is3600frames.
        // These are literal clock expectations, not the scheduler's seam projection.
        expect(sources.map((source) => Math.round(Number(source.start.mock.calls[0]?.[0]) * 48_000))).toEqual([
            388_800, 392_400,
        ]);
        expect(playheadClockRef.pendingLoopSeam).toMatchObject({
            loopStart: 0.125,
            loopEnd: 1.675,
            passIndex: 1,
        });
        expect(workers).toHaveLength(1);

        await deliverTickAt(8.175);

        expect(playheadClockRef.pendingLoopSeam).toBeNull();
        expect(playheadClockRef.beat).toBeCloseTo(0.125, 12);
        expect(sources).toHaveLength(2);
        expect(sources.map((source) => source.start.mock.calls.length)).toEqual([1, 1]);
        expect(sources.map((source) => source.buffer)).not.toContain(excluded);
    });

    it('admits the incoming pass on the next tick when the dying window spends the refill budget', async () => {
        firstSourceCostMs = 40;

        const { dying, incoming, excluded } = await startBeforeLoopEnd();

        expect(sources.map((source) => source.buffer)).toEqual([dying]);
        expect(Math.round(Number(sources[0]?.start.mock.calls[0]?.[0]) * 48_000)).toBe(388_800);

        await deliverTickAt(8.1);

        expect(sources).toHaveLength(2);
        expect(sources[1]?.buffer).toBe(incoming);
        expect(sources.map((source) => source.buffer)).not.toContain(excluded);
        expect(sources.map((source) => source.start.mock.calls.length)).toEqual([1, 1]);
        expect(Math.round(Number(sources[1]?.start.mock.calls[0]?.[0]) * 48_000)).toBe(392_400);
    });
});
