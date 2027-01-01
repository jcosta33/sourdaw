import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { projectOfflineAudioClipPlaybacks } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function getTrack(trackId: string) {
    return trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
}

async function run(action: AppAction) {
    return executeAppAction(action, { source: 'manual' });
}

describe('flattenTrack printed latency undo integration', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('flatten track latency undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set(null);
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set(null);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each([
        {
            name: 'newly frozen track with recorded printedLatencySeconds',
            freezeRenderSettings: {
                sampleRate: 48000,
                bitDepth: 32,
                channelCount: 2,
                tailLengthSeconds: 0.006,
                printedLatencySeconds: 0.006,
                bakeVersion: 2,
            },
        },
        {
            name: 'older freeze without printedLatencySeconds (devices still on track)',
            freezeRenderSettings: {
                sampleRate: 48000,
                bitDepth: 32,
                channelCount: 2,
                tailLengthSeconds: 0.006,
            },
        },
    ])(
        'aligns flattened clip entry to frame 0 and round-trips undo/redo for a $name',
        async ({ freezeRenderSettings }) => {
            const sourceClip = ClipDummy.create({
                id: 'clip-1',
                trackId: 'track-1',
                type: 'midi',
                audioBufferId: undefined,
                startBeat: 2,
                endBeat: 6,
            });
            const devices = [
                {
                    id: 'comp-1',
                    name: 'Compressor',
                    type: 'builtin-compressor',
                    bypassed: false,
                    parameterValues: { 'comp-auto-makeup': 0 },
                },
            ];
            const freezeState = {
                status: 'frozen' as const,
                freezeId: 'freeze-1',
                frozenBufferId: 'buffer-1',
                renderSettings: freezeRenderSettings,
            };
            trackStore.set({
                tracks: [
                    TrackDummy.create({
                        id: 'track-1',
                        name: 'Synth',
                        kind: 'midi',
                        clips: [sourceClip],
                        devices,
                        frozen: true,
                        frozenBufferId: 'buffer-1',
                        freezeState,
                    }),
                ],
                selectedTrackId: 'track-1',
                ghostClips: [],
            });

            await run({ type: 'flattenTrack', payload: { trackId: 'track-1' } });

            const flattenedTrack = getTrack('track-1');
            expect(flattenedTrack?.devices).toEqual([]);
            expect(flattenedTrack?.frozen).toBe(false);
            expect(flattenedTrack?.clips).toHaveLength(1);
            const flattenedClip = flattenedTrack!.clips[0]!;
            expect(flattenedClip.audioOffsetSeconds).toBeCloseTo(0.006, 10);
            expect(flattenedClip.endBeat).toBeCloseTo(6, 10);

            // At 120 BPM (0.5 s/beat), beat 2..6 spans 2.0 s, and the baked buffer
            // carries 0.006 s of printed latency at its head.
            const playbacks = projectOfflineAudioClipPlaybacks({
                clip: flattenedClip,
                bufferDurationSeconds: 2.006,
                regionStartBeat: 2,
                regionStartSec: 1,
                durationSeconds: 4,
                compensationDelay: 0,
                projectBeatToSeconds: (beat) => beat * 0.5,
                resolveTempoAtBeat: () => 120,
            });
            expect(playbacks).toHaveLength(1);
            expect(playbacks[0]?.startSec).toBeCloseTo(0, 10);
            expect(playbacks[0]?.bufferOffsetSec).toBeCloseTo(0.006, 10);

            await undo();

            expect(getTrack('track-1')).toMatchObject({
                kind: 'midi',
                devices,
                frozen: true,
                frozenBufferId: 'buffer-1',
                freezeState,
            });
            expect(getTrack('track-1')?.clips).toEqual([sourceClip]);

            await redo();

            const redoneTrack = getTrack('track-1');
            expect(redoneTrack?.devices).toEqual([]);
            expect(redoneTrack?.frozen).toBe(false);
            expect(redoneTrack?.clips).toEqual([flattenedClip]);
            expect(redoneTrack?.clips[0]?.audioOffsetSeconds).toBeCloseTo(0.006, 10);
        }
    );
});
