import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    tick,
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { secondsBetweenBeats } from '../../../models/TempoMap';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { transportStore } from '../../../stores/transportStore';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('commits a non-wrapping punch on its captured media origin instead of its start beat', async () => {
        const tempo = transportStore.value!.tempo;
        transportStore.set({ ...transportStore.value!, isLooping: false, playheadPosition: 10 });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        // The punch opens on the beat-10 tick, so its sample zero is the
        // beat-10 sample and the 100 ms latency puts the captured media 0.1 s
        // before the punch: 4.9 s at the 120 BPM governing beat 10.
        expect(hardware.zeroFrame).toBe(Math.round(50 * hardware.sampleRate));

        await advanceUntil(() => hardware.now >= 52);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip).toBeDefined();
        expect(clip.startBeat).toBeCloseTo(10, 10);
        // The offset is the lead-in before the punch in the unit the readers
        // seek in: 0.1 s of media at the tempo governing the clip start.
        expect(clip.audioOffsetBeats).toBeCloseTo(0.2, 10);
        const playedOriginSeconds =
            secondsBetweenBeats(tempoMapStore.value!.changes, 0, clip.startBeat, tempo) -
            (60 * (clip.audioOffsetBeats ?? 0)) / tempo;
        expect(playedOriginSeconds).toBeCloseTo(5 - hardware.latencySeconds, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        // Playback enters the file past the captured pre-punch lead instead of
        // replaying that lead from the punch beat, which is what sounds late.
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0.1, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
    it.each([
        {
            caseName: 'a first frame early by the latency advance',
            zeroFrameSeconds: 50,
            latency: { base: 0.02, output: 0.03, track: 0.05 },
            expectedStartBeat: 10,
            expectedOffsetBeats: 0.2,
            expectedEndBeat: 13.8,
            expectedSourceSeconds: 0.1,
            expectedLeadingSilenceSeconds: 0,
            expectedDurationSeconds: 1.9,
        },
        {
            caseName: 'a first frame late beyond the latency advance',
            zeroFrameSeconds: 50.2,
            latency: { base: 0.02, output: 0.03, track: 0.05 },
            expectedStartBeat: 10.2,
            expectedOffsetBeats: undefined,
            expectedEndBeat: 13.8,
            expectedSourceSeconds: 0,
            expectedLeadingSilenceSeconds: 0,
            expectedDurationSeconds: 1.8,
        },
        {
            caseName: 'a first frame late with zero latency advance',
            zeroFrameSeconds: 50.2,
            latency: { base: 0, output: 0, track: 0 },
            expectedStartBeat: 10.4,
            expectedOffsetBeats: undefined,
            expectedEndBeat: 14,
            expectedSourceSeconds: 0,
            expectedLeadingSilenceSeconds: 0,
            expectedDurationSeconds: 1.8,
        },
        {
            caseName: 'a first frame before the boundary beyond the latency advance',
            zeroFrameSeconds: 49.9,
            latency: { base: 0.02, output: 0.03, track: 0.05 },
            expectedStartBeat: 10,
            expectedOffsetBeats: 0.4,
            expectedEndBeat: 13.8,
            expectedSourceSeconds: 0.2,
            expectedLeadingSilenceSeconds: 0,
            expectedDurationSeconds: 1.9,
        },
    ])('latency-aligns a non-wrapping punch with $caseName through the completion receipt', async (scenario) => {
        hardware.latencySeconds = scenario.latency.base;
        hardware.outputLatency = scenario.latency.output;
        hardware.trackLatency = scenario.latency.track;
        transportStore.set({ ...transportStore.value!, isLooping: false, playheadPosition: 10 });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        hardware.deferFirstFrame = true;
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        // The completed session's receipt — not promise resolution — carries
        // the first captured frame's audio-context time.
        expect(hardware.zeroFrame).toBe(0);
        hardware.zeroFrame = Math.round(scenario.zeroFrameSeconds * hardware.sampleRate);
        await advanceUntil(() => hardware.now >= 52);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(scenario.expectedStartBeat, 10);
        expect(clip.endBeat).toBeCloseTo(scenario.expectedEndBeat, 10);
        let expectedOffset: ReturnType<typeof expect.closeTo> | undefined;
        if (scenario.expectedOffsetBeats !== undefined) {
            expectedOffset = expect.closeTo(scenario.expectedOffsetBeats, 10);
        }
        expect(clip.audioOffsetBeats).toEqual(expectedOffset);
        expect(transportStore.value?.punchInBeat).toBe(10);
        expect(transportStore.value?.punchOutBeat).toBe(14);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const source = hardware.sourceStarts[0]!;
        expect(source.sourceSeconds).toBeCloseTo(scenario.expectedSourceSeconds, 10);
        expect(source.contextSeconds).toBeCloseTo(
            hardware.now + scenario.latency.track + scenario.expectedLeadingSilenceSeconds,
            10
        );
        expect(source.durationSeconds).toBeCloseTo(scenario.expectedDurationSeconds, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
    it('converts a punched take offset at the flat tempo governing its start beat', async () => {
        tempoMapStore.set({
            changes: [
                { id: 'initial', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slower', beat: 8, tempo: 60, curve: 'instant' },
            ],
        });
        hardware.latencySeconds = 0.1;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isLooping: false, playheadPosition: 10 });
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        hardware.zeroFrame = Math.round(50.0 * hardware.sampleRate);
        await advanceUntil(() => hardware.now >= 54);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(10, 10);
        expect(clip.endBeat).toBeCloseTo(13.9, 10);
        // +0.0 s of boundary-minus-capture displacement plus the 0.1 s latency
        // advance leaves a +0.1 beat seek: the flat 60 BPM at beat 10, not the
        // 120 BPM base or an integral across the map.
        expect(clip.audioOffsetBeats).toBeCloseTo(0.1, 10);
        expect(transportStore.value?.punchInBeat).toBe(10);
        expect(transportStore.value?.punchOutBeat).toBe(14);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0.1, 10);
        expect(hardware.sourceStarts[0]!.contextSeconds).toBeCloseTo(hardware.now, 10);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(3.9, 10);
        expectProjectProjection();
    });
    it.each([
        { route: 'manual' as const, startBeat: 9.8, offsetBeats: 0, offsetStored: false },
        { route: 'punch' as const, startBeat: 10, offsetBeats: 0.2, offsetStored: true },
    ])('$route records the same mocked capture timing with the same content alignment', async (scenario) => {
        hardware.latencySeconds = 0.1;
        transportStore.set({ ...transportStore.value!, isLooping: false, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 50;
        playheadPositionRef.current = 10;
        if (scenario.route === 'punch') {
            transportStore.set({ ...transportStore.value!, isPlaying: false });
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true });
        } else {
            toggleRecording();
        }
        startPlayheadScheduler();
        await tick(0);
        await vi.waitFor(() => expect(hardware.starts).toBe(1), { interval: 1 });
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1), { interval: 1 });
        await advanceUntil(() => hardware.now >= 52);
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip.startBeat).toBeCloseTo(scenario.startBeat, 10);
        expect(clip.audioOffsetBeats === undefined).toBe(!scenario.offsetStored);
        expect(clip.audioOffsetBeats ?? 0).toBeCloseTo(scenario.offsetBeats, 10);
        // The same capture timing enters its media at the same beat and
        // ends on the same last captured frame: the punch route keeps the
        // clip on its punch-in anchor and expresses the lead as a source
        // offset, the manual route opens the clip at the media origin.
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(9.8, 10);
        expect(clip.endBeat).toBeCloseTo(13.8, 10);
        expectProjectProjection();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        const clips = structuredClone(recordedClips());
        const takes = structuredClone(lane().takes);
        await undo();
        expect(recordedClips()).toEqual([]);
        expectProjectProjection();
        await redo();
        expect(recordedClips()).toEqual(clips);
        expect(lane().takes).toEqual(takes);
        expectProjectProjection();
    });
});
