import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    getAudioContext,
    getCompensationDelay,
    getCurrentTime,
    getMixLatencySeconds,
    scheduleTrackGain,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    recordAutomationValue,
    setAutomationRecordingDependencies,
    startAutomationRecording,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { defaultTransportState } from '../../../../models/TransportState';
import { tempoMapStore } from '../../../../stores/tempoMapStore';
import { transportStore } from '../../../../stores/transportStore';
import { applyAutomation } from '../applyAutomation';
import { beginAutomationTick } from '../beginAutomationTick';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: vi.fn(),
    getCurrentTime: vi.fn(),
    getCompensationDelay: vi.fn(),
    getMixLatencySeconds: vi.fn(),
    scheduleTrackGain: vi.fn(),
    isDeviceCarriedByNativeSession: vi.fn(() => false),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    commitUndoEntry: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

describe('automation recording and playback alignment under track/mix latency', () => {
    const context = { baseLatency: 0, outputLatency: 0 } as AudioContext;

    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('automation record playback alignment');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();

        vi.mocked(getAudioContext).mockReturnValue(context);
        // Armed track carries a 50 ms latent device; mix latency is 50 ms while per-track playback hold is 0 ms.
        // At 120 BPM (2 beats/sec), moving the fader at raw beat 4.0 corresponds to heard beat 3.9.
        vi.mocked(getMixLatencySeconds).mockReturnValue(0.05);
        vi.mocked(getCompensationDelay).mockReturnValue(0);

        setAutomationRecordingDependencies({
            getAudioContext,
            getMixLatencySeconds,
        });

        const baseTrack = createTrack({
            id: 'track-armed',
            name: 'Armed Latent',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            tracks: [
                {
                    ...baseTrack,
                    armed: true,
                    automationMode: 'latch',
                    devices: [
                        { id: 'dev-1', name: 'Comp', type: 'external-plugin', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
            selectedTrackId: 'track-armed',
            ghostClips: [],
        });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-gain',
                    trackId: 'track-armed',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 0 });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        stopAutomationRecording();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('records at the heard beat (rawBeat - mixLatency) and replays at now + getCompensationDelay', () => {
        startAutomationRecording();
        // Musician hears beat 3.9 when raw clock reaches beat 4.0 and moves the fader to 0.35.
        recordAutomationValue('track-armed', 'gain', 0.35, 4.0);
        stopAutomationRecording(4.0);

        const recordedPoints = automationStore.value?.lanes[0]?.points ?? [];
        expect(recordedPoints).toHaveLength(1);
        expect(recordedPoints[0]?.beat).toBeCloseTo(3.9, 9);
        expect(recordedPoints[0]?.value).toBe(0.35);

        // Replay when a 150 ms other track enters the mix (so armed track's playback hold becomes 0.10 s):
        // At beat 3.9 (now = 1.95 s), applyAutomation schedules the gain write at now + 0.10 = 2.05 s,
        // which passes through the 50 ms track device to land at output time 2.10 s (aligned with heard beat 3.9).
        vi.mocked(getCompensationDelay).mockReturnValue(0.1);
        vi.mocked(getCurrentTime).mockReturnValue(1.95);
        trackStore.set({
            tracks: trackStore.value!.tracks.map((track) => ({ ...track, automationMode: 'read' })),
            selectedTrackId: 'track-armed',
            ghostClips: [],
        });

        const tick = beginAutomationTick({ currentBeat: 3.9, gainAutomationTrackIds: new Set(['track-armed']) });
        expect(tick).not.toBeNull();
        expect(tick?.compensationFor('track-armed')).toBeCloseTo(0.1, 9);
        expect(tick?.compensatedBeatFor('track-armed')).toBeCloseTo(3.7, 9);

        applyAutomation(3.9);

        expect(scheduleTrackGain).toHaveBeenCalledWith('track-armed', 0.35, 2.05);
    });
});
