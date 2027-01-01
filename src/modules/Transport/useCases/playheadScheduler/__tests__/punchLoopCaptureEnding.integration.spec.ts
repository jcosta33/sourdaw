import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    TICK_SECONDS,
    tick,
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
    type Project,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { executePlayheadSeek } from '../../transportControls/executePlayheadSeek';
import { finalizeAutomaticRecording } from '../../transportControls/finalizeAutomaticRecording';
import { pausePlayback } from '../../transportControls/pausePlayback';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { stopActiveRecording } from '../../transportControls/stopActiveRecording';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    function expectFlatTakesOnClip(clip: { id: string; startBeat: number; endBeat: number }): void {
        const flat = lane().takes.filter((take) => take.clipId === clip.id && take.sourceOffsetBeats === undefined);
        expect(flat).toHaveLength(1);
        expect(flat[0]!.startBeat).toBe(clip.startBeat);
        expect(flat[0]!.endBeat).toBe(clip.endBeat);
    }

    async function expectUncompedSourceEnding(endBeat: number): Promise<void> {
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        const clip = recordedClips()[0]!;
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const source = hardware.sourceStarts[0]!;
        expect(source.contextSeconds + source.durationSeconds - hardware.now).toBeCloseTo(
            (endBeat - clip.startBeat) / 2,
            10
        );
        const firstFrame = Math.round(source.sourceSeconds * hardware.sampleRate);
        const lastFrame = Math.round((source.sourceSeconds + source.durationSeconds) * hardware.sampleRate) - 1;
        expect(hardware.buffer!.getChannelData(0)[firstFrame]).toBe(firstFrame);
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
        expect(lastFrame).toBeLessThan(hardware.buffer!.length - 1);
    }

    it.each([60, 240])(
        'retains the source ending and intended carrier after a real %s BPM edit before Stop',
        async (tempo) => {
            hardware.now = 51;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
            playheadPositionRef.current = 10;
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            startPlayheadScheduler();
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const soundedBoundary = schedulerSession.pendingSeam!.seamAudioTime;
            await advanceUntil(() => hardware.now >= soundedBoundary);
            const completedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
            await executeAppAction({ type: 'setTempo', payload: { bpm: tempo } }, { skipUndo: true });
            await tick(0.0625);
            await advanceUntil(
                () => playheadPositionRef.current >= 8.2 && hardware.now > soundedBoundary + hardware.latencySeconds
            );
            await stopPlayback();
            const completed = lane().takes.find((take) => take.id === completedId)!;
            expect(completed.passDepthSeconds).toBeCloseTo(0.1, 10);
            expect(completed.passSourceEndSeconds).toBeCloseTo(1.1, 10);
            const incoming = lane().takes.find(
                (take) => take.id !== completedId && take.passDepthSeconds !== undefined
            )!;
            expect(incoming.passDepthSeconds).toBeCloseTo(1.1, 10);
            expect(incoming.passSourceEndSeconds!).toBeGreaterThan(incoming.passDepthSeconds!);
            expect(completed.endBeat).toBeLessThanOrEqual(12);
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: completed.id, startBeat: 10, endBeat: 16 },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 10
            )!;
            expect(selected.regionEndBeat).toBeCloseTo(Math.min(12, 10 + tempo / 60), 10);
            const sourceEnd =
                ((selected.audioOffsetBeats ?? 0) * 60) / tempo +
                ((selected.regionEndBeat - selected.regionStartBeat) * 60) / tempo;
            expect(sourceEnd).toBeLessThanOrEqual(completed.passSourceEndSeconds! + 1e-10);
            expect(hardware.buffer!.getChannelData(0)[52799]).toBe(52799);
            expect(recordedClips()[0]!.endBeat).toBeLessThanOrEqual(12);
            const takes = structuredClone(lane().takes);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            await undo();
            await redo();
            expect(lane().takes).toEqual(takes);
            expectProjectProjection();
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: completed.id, startBeat: 10, endBeat: 16 },
                },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'trimClipEnd', payload: { clipId: recordedClips()[0]!.id, newEndBeat: 16 } },
                { skipUndo: true }
            );
            const revealed = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 10
            )!;
            const revealedEnd =
                ((revealed.audioOffsetBeats ?? 0) * 60) / tempo +
                ((revealed.regionEndBeat - revealed.regionStartBeat) * 60) / tempo;
            expect(revealedEnd).toBeCloseTo(1.1, 10);
            expect(lane().takes.find((take) => take.id === completedId)?.passSourceEndSeconds).toBeCloseTo(1.1, 10);
        }
    );
    it('places manual PCM whose first frame arrives after a sounded seam between the last tick and Stop', async () => {
        hardware.now = 51;
        hardware.deferFirstFrame = true;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        playheadPositionRef.current = 11.8;
        playheadClockRef.beat = 11.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        expect(playheadWrapCountRef.current).toBe(0);
        hardware.now = 51.125;
        hardware.zeroFrame = Math.round(hardware.now * hardware.sampleRate);
        hardware.now = 51.375;
        await stopPlayback();
        const clip = recordedClips()[0]!;
        expect(clip.startBeat - (clip.audioOffsetBeats ?? 0)).toBeCloseTo(11.85, 10);
        expectProjectProjection();
    });
    it('keeps the captured tail when Stop precedes a planned seam between scheduler ticks', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 11.8 });
        playheadPositionRef.current = 11.8;
        playheadClockRef.beat = 11.8;
        playheadClockRef.audioTimeSeconds = 51;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        expect(schedulerSession.pendingSeam?.seamAudioTime).toBeCloseTo(51.1, 10);
        const plannedId = lane().takes.find((take) => take.sourceOffsetBeats === 0)!.id;
        hardware.now = 51.09;
        await stopPlayback();

        expect(hardware.buffer!.length).toBe(4320);
        expect(hardware.buffer!.duration).toBeCloseTo(0.09, 10);
        const clip = recordedClips()[0]!;
        // The only planned wrap take never sounded, so it does not pull the
        // clip back to the loop start; the one-beat minimum extends its clip
        // extent past the captured tail, which the pass take keeps at 11.98.
        expect(clip.startBeat).toBeCloseTo(11.8, 10);
        expect(clip.endBeat).toBeCloseTo(12.8, 10);
        const takes = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
        expect(takes).toHaveLength(1);
        expect(takes[0]!.id).toBe(plannedId);
        expect(takes[0]!.endBeat).toBeCloseTo(11.98, 10);
        expect(takes[0]!.passDepthSeconds).toBe(0);
        expect(takes[0]!.passSourceEndSeconds).toBeCloseTo(0.09, 10);

        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(11.8, 12, 11.8, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        expect(hardware.sourceStarts[0]!.sourceSeconds).toBeCloseTo(0, 10);
        expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo(0.09, 10);
        const lastFrame = Math.round(hardware.sourceStarts[0]!.durationSeconds * hardware.sampleRate) - 1;
        expect(lastFrame).toBe(4319);
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(4319);
        expectProjectProjection();
    });
    it.each([51.99, 52, 52.01])('does not hear a future rendered wrap before output Stop at %s', async (stopTime) => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.nativePresentationLead = 0.125;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 51.875);
        hardware.now = stopTime;
        await stopPlayback();
        const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
        expect(placed).toHaveLength(stopTime <= 52 ? 1 : 2);
        const first = placed.find((take) => take.sourceOffsetBeats === 0)!;
        expect(first.passSourceEndSeconds).toBeCloseTo(Math.min(stopTime, 52) - 51, 10);
        expect(first.endBeat).toBeCloseTo(Math.min(12, 10 + (stopTime - 51) * 2), 10);
        const expectIncomingWrapPass = (): void => {
            const incoming = placed.find((take) => take.id !== first.id)!;
            expect(incoming.passDepthSeconds).toBeCloseTo(1, 10);
            expect(incoming.passSourceEndSeconds).toBeCloseTo(1.01, 10);
        };
        if (stopTime > 52) {
            expectIncomingWrapPass();
        }
        expect(hardware.buffer!.length).toBe(Math.round((stopTime - 51) * 48000));
        expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
        expectProjectProjection();
    });
    it.each(['stop', 'pause', 'seek', 'record', 'automatic'] as const)(
        '%s retires the unsounded planned tail at its physical capture end',
        async (ending) => {
            transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const planned = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
            const endingBeat = playheadClockRef.beat;
            expect(hardware.now).toBeLessThan(schedulerSession.pendingSeam!.seamAudioTime);
            if (ending === 'stop') {
                await stopPlayback();
            } else if (ending === 'pause') {
                pausePlayback();
            } else if (ending === 'seek') {
                await executePlayheadSeek(16);
            } else if (ending === 'automatic') {
                finalizeAutomaticRecording(12);
                await stopActiveRecording();
            } else {
                toggleRecording();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const committed = lane().takes.find((take) => take.id === planned.id)!;
            expect(committed.endBeat).toBeCloseTo(endingBeat - hardware.latencySeconds * 2, 10);
            expect(committed.passDepthSeconds).toBeCloseTo(0.1 + preRollSeconds, 10);
            expect((committed.endBeat - committed.startBeat) / 2 + committed.passDepthSeconds!).toBeCloseTo(
                hardware.buffer!.duration,
                10
            );
            expectProjectProjection();
            const raw = getCrdtDoc<Project>('root')!.takeLanes.lanes[0]!.takes.find((take) => take.id === planned.id)!;
            expect(raw).toEqual(committed);
        }
    );
    it.each(['stop', 'pause'] as const)(
        '%s between scheduler ticks ends the closing pass on its last captured frame',
        async (ending) => {
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            await advanceUntil(() => playheadWrapCountRef.current >= 2 && playheadClockRef.beat >= 9);
            // The gesture lands part-way to the next tick: the published beat
            // is the last tick's, and the audio clock has moved on since.
            hardware.now += TICK_SECONDS / 2;
            const gestureBeat = playheadClockRef.beat + (hardware.now - playheadClockRef.audioTimeSeconds) * 2;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const closing = lane().takes.reduce((latest, take) =>
                (take.passDepthSeconds ?? -1) > (latest.passDepthSeconds ?? -1) ? take : latest
            );
            // Capture stops at the gesture, so its last frame sounds one
            // recording latency before the gesture beat.
            expect(closing.startBeat).toBe(8);
            expect(closing.endBeat).toBeCloseTo(gestureBeat - hardware.latencySeconds * 2, 6);
            expect(closing.passSourceEndSeconds).toBeCloseTo(hardware.buffer!.duration, 10);
            expectProjectProjection();
        }
    );
    it.each(['stop', 'pause'] as const)(
        '%s between scheduler ticks ends an unwrapped punch take on its last captured frame',
        async (ending) => {
            // Under the tick's age, so a clip closed on the published beat would
            // cut captured PCM the latency-compensated capture end still holds.
            hardware.latencySeconds = 0.01;
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.5 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true, isLooping: false });
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1 && playheadClockRef.beat >= 10);
            expect(transportStore.value?.isRecording).toBe(true);
            hardware.now += TICK_SECONDS / 2;
            const gestureBeat = playheadClockRef.beat + (hardware.now - playheadClockRef.audioTimeSeconds) * 2;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const capturedEndBeat = gestureBeat - hardware.latencySeconds * 2;
            expect(recordedClips()).toHaveLength(1);
            expect(recordedClips()[0]!.endBeat).toBeCloseTo(capturedEndBeat, 6);
            expectFlatTakesOnClip(recordedClips()[0]!);
            expectProjectProjection();
        }
    );
    it.each(['stop', 'pause'] as const)(
        'an ordinary %s between scheduler ticks leaves the flat take on the latency-compensated clip',
        async (ending) => {
            hardware.latencySeconds = 0.01;
            transportStore.set({ ...transportStore.value!, isLooping: false });
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            await advanceUntil(() => hardware.starts === 1 && playheadClockRef.beat >= 9.5);
            hardware.now += TICK_SECONDS / 2;
            const gestureBeat = playheadClockRef.beat + (hardware.now - playheadClockRef.audioTimeSeconds) * 2;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
            }
            await vi.waitFor(() => expect(recordedClips()[0]?.audioBufferId).toBeTruthy(), { interval: 1 });
            await recordingLifecycle.waitForCommits();
            const clip = recordedClips()[0]!;
            // The recorder opened the take on the record point, beat 8; the
            // compensated clip starts elsewhere, so an unfitted take would show it.
            expect(clip.startBeat).not.toBeCloseTo(8, 3);
            expect(clip.endBeat).toBeCloseTo(gestureBeat - hardware.latencySeconds * 2, 6);
            expectFlatTakesOnClip(clip);
            expectProjectProjection();
        }
    );
    it.each([
        { kind: 'midi', ending: 'stop', lastTickBeat: 11.45 },
        { kind: 'midi', ending: 'pause', lastTickBeat: 11.45 },
        { kind: 'audio', ending: 'stop', lastTickBeat: 11.45 },
        { kind: 'audio', ending: 'pause', lastTickBeat: 11.45 },
        { kind: 'midi', ending: 'stop', lastTickBeat: 11.3 },
        { kind: 'midi', ending: 'pause', lastTickBeat: 11.3 },
        { kind: 'audio', ending: 'stop', lastTickBeat: 11.3 },
        { kind: 'audio', ending: 'pause', lastTickBeat: 11.3 },
    ] as const)(
        'a $kind punch $ending 0.04 s after a tick at $lastTickBeat closes no later than the punch-out',
        async ({ kind, ending, lastTickBeat }) => {
            const punchOutBeat = 11.5;
            hardware.latencySeconds = 0.01;
            let trackId = TRACK_ID;
            if (kind === 'midi') {
                trackId = 'punch-out-midi';
                await executeAppAction(
                    { type: 'armTrack', payload: { trackId: TRACK_ID, armed: false } },
                    { skipUndo: true }
                );
                await executeAppAction(
                    { type: 'addTrack', payload: { id: trackId, kind: 'midi', name: 'Punch-out MIDI' } },
                    { skipUndo: true }
                );
                await executeAppAction({ type: 'armTrack', payload: { trackId, armed: true } }, { skipUndo: true });
            }
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: punchOutBeat } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true, isLooping: false });
            startPlayheadScheduler();
            await advanceUntil(() => playheadClockRef.beat + TICK_SECONDS * 2 > lastTickBeat);
            if (playheadClockRef.beat < lastTickBeat) {
                await tick((lastTickBeat - playheadClockRef.beat) / 2);
            }
            expect(playheadClockRef.beat).toBeCloseTo(lastTickBeat, 10);
            expect(transportStore.value?.isRecording).toBe(true);
            // The audio clock moves on with no tick: a gesture past 11.5 lands
            // before the tick that would fire the punch-out.
            hardware.now += 0.04;
            const gestureBeat = lastTickBeat + 0.08;
            if (ending === 'stop') {
                await stopPlayback();
            } else {
                pausePlayback();
                await recordingLifecycle.waitForClosing();
            }
            await recordingLifecycle.waitForCommits();
            const clips = trackStore.value!.tracks.find((track) => track.id === trackId)!.clips;
            expect(clips).toHaveLength(1);
            const expectMidiCaptureEnding = (closingBeat: number): void => {
                expect(clips[0]!.endBeat).toBeCloseTo(closingBeat, 10);
                const takes = takeLaneStore.value!.lanes.find((row) => row.trackId === trackId)!.takes;
                expect(takes).toHaveLength(1);
                expect(takes[0]!.endBeat).toBeCloseTo(closingBeat, 10);
            };
            const expectAudioCaptureEnding = (): void => {
                expect(clips[0]!.audioBufferId).toBeTruthy();
                const capturedEndBeat = gestureBeat - hardware.latencySeconds * 2;
                expect(clips[0]!.endBeat).toBeCloseTo(Math.min(capturedEndBeat, punchOutBeat), 6);
                expectFlatTakesOnClip(clips[0]!);
            };
            if (kind === 'midi') {
                expectMidiCaptureEnding(Math.min(gestureBeat, punchOutBeat));
            } else {
                expectAudioCaptureEnding();
            }
            expectProjectProjection();
        }
    );
    it('bounds uncomped ordinary Stop playback before any planned seam despite excess drain', async () => {
        toggleRecording();
        await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
        const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
        await advanceUntil(() => playheadClockRef.beat >= 9.5);
        expect(schedulerSession.pendingSeam).toBeNull();
        const intendedEnd = playheadClockRef.beat;
        hardware.drainSeconds = 1;
        await stopActiveRecording();
        const clip = recordedClips()[0]!;
        expect(clip.endBeat).toBeCloseTo(intendedEnd, 10);
        expect(resolveClipsWithComping(TRACK_ID, recordedClips())[0]?.endBeat).toBeCloseTo(intendedEnd, 10);
        expect(hardware.buffer!.duration).toBeCloseTo((intendedEnd - 8) / 2 + 1 + preRollSeconds, 10);
        expect(hardware.buffer!.getChannelData(0).at(-1)).toBe(hardware.buffer!.length - 1);
        await expectUncompedSourceEnding(intendedEnd);
        expectProjectProjection();
    });
    it.each([
        { route: 'manual', completionTempo: 60 },
        { route: 'automatic', completionTempo: 60 },
        { route: 'manual', completionTempo: 120 },
        { route: 'automatic', completionTempo: 120 },
    ] as const)(
        '$route keeps the intended pending-tail end through a delayed excess drain at $completionTempo BPM',
        async ({ route, completionTempo }) => {
            transportStore.set({ ...transportStore.value!, playheadPosition: 10 });
            toggleRecording();
            await vi.waitFor(() => expect(schedulerSession.worker?.onmessage).toBeTruthy(), { interval: 1 });
            const preRollSeconds = playheadClockRef.audioTimeSeconds - hardware.zeroFrame / hardware.sampleRate;
            await advanceUntil(() => schedulerSession.pendingSeam !== null);
            const planned = lane().takes.find((take) => take.sourceOffsetBeats === 0)!;
            const intendedEnd = route === 'automatic' ? 11.8 : playheadClockRef.beat;
            let release!: () => void;
            hardware.flushGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            hardware.drainSeconds = 1;
            if (route === 'automatic') {
                finalizeAutomaticRecording(intendedEnd);
            }
            const stopping = stopActiveRecording();
            expect(activeRecordingRef.current).toEqual([]);
            await executeAppAction({ type: 'setTempo', payload: { bpm: completionTempo } }, { skipUndo: true });
            hardware.now += 1;
            release();
            await stopping;
            const committed = lane().takes.find((take) => take.id === planned.id)!;
            const firstPassDepthSeconds = 0.1 + preRollSeconds;
            const intendedSourceEnd = firstPassDepthSeconds + (intendedEnd - 10) / 2;
            const expectedEnd = Math.min(
                intendedEnd,
                10 + ((intendedSourceEnd - firstPassDepthSeconds) * completionTempo) / 60
            );
            expect(committed.endBeat).toBeCloseTo(expectedEnd, 10);
            expect(committed.passSourceEndSeconds).toBeCloseTo(intendedSourceEnd, 10);
            expect(committed.passSourceEndSeconds!).toBeLessThan(hardware.buffer!.duration);
            const expectTempo120Completion = async (): Promise<void> => {
                expect(resolveClipsWithComping(TRACK_ID, recordedClips())[0]?.endBeat).toBeCloseTo(intendedEnd, 10);
                await expectUncompedSourceEnding(intendedEnd);
            };
            if (completionTempo === 120) {
                await expectTempo120Completion();
            }
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: { trackId: TRACK_ID, takeId: committed.id, startBeat: 10, endBeat: 12 },
                },
                { skipUndo: true }
            );
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (entry) => entry.regionStartBeat === 10
            )!;
            const terminalFileSeconds =
                ((selected.audioOffsetBeats ?? 0) * 60) / completionTempo +
                ((selected.regionEndBeat - selected.regionStartBeat) * 60) / completionTempo;
            const expectedCompFileEnd = Math.min(
                intendedSourceEnd,
                firstPassDepthSeconds + ((intendedEnd - 10) * 60) / completionTempo
            );
            expect(terminalFileSeconds).toBeCloseTo(expectedCompFileEnd, 10);
            expect(Math.round(terminalFileSeconds * hardware.sampleRate) - 1).toBeLessThan(hardware.buffer!.length);
            expect(selected.regionEndBeat).toBeCloseTo(expectedEnd, 10);
            expect(committed.passDepthSeconds).toBeCloseTo(firstPassDepthSeconds, 10);
            expectProjectProjection();
            const committedClip = structuredClone(recordedClips()[0]);
            const committedTakes = structuredClone(lane().takes);
            await undo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([]);
            await redo();
            flushAutomergeStorageWrites();
            expect(recordedClips()).toEqual([committedClip]);
            expect(lane().takes).toEqual(committedTakes);
            expectProjectProjection();
        }
    );
    it.each([0, 0.1])('waits for native audible out and the input frontier with latency %s', async (latency) => {
        hardware.now = 51;
        hardware.latencySeconds = latency;
        hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.53 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const bound = schedulerSession.automaticPunch?.read();
        if (bound?.status !== 'bounded') {
            throw new Error('Native punch did not admit a dated ending');
        }
        hardware.nativeAudibleNow = hardware.now;
        await advanceUntil(() => hardware.now > bound.ending.contextSeconds + 0.05);
        expect(transportStore.value?.isRecording).toBe(true);
        expect(hardware.flushes).toBe(0);
        hardware.captureEndSeconds = bound.ending.contextSeconds + latency - 0.01;
        hardware.nativeAudibleNow = bound.ending.contextSeconds;
        await tick();
        expect(transportStore.value?.isRecording).toBe(true);
        expect(hardware.flushes).toBe(0);
        hardware.captureEndSeconds = bound.ending.contextSeconds + latency;
        await tick();
        await recordingLifecycle.waitForCommits();
        expect(transportStore.value?.isRecording).toBe(false);
        expect(hardware.flushes).toBe(1);
        const clip = recordedClips()[0]!;
        expect(clip.endBeat).toBeCloseTo(11.53, 10);
        expect(clip.muted).toBe(false);
        const lastFrame = Math.round(hardware.captureEndSeconds * hardware.sampleRate) - hardware.zeroFrame - 1;
        expect(hardware.buffer!.getChannelData(0)[lastFrame]).toBe(lastFrame);
        const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
            '../../scheduling/scheduleAudioClips'
        );
        hardware.sourceStarts = [];
        scheduleAudioClips(clip.startBeat, clip.endBeat, clip.startBeat, new Set(), new Set(), [], {
            ...transportStore.value!,
            isLooping: false,
        });
        expect(hardware.sourceStarts).toHaveLength(1);
        const playback = hardware.sourceStarts[0]!;
        expect(playback.sourceSeconds + playback.durationSeconds).toBeCloseTo(hardware.buffer!.duration, 10);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectProjectProjection();
    });
});
