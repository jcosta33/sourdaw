import '../../../__tests__/punchLoopCapturePlacementHardware';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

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
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('automatically recovers full muted native PCM after a proven owned history gap', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
        await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
        await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.5 } }, { skipUndo: true });
        await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        startPlayheadScheduler();
        await advanceUntil(() => hardware.starts === 1);
        const clipId = activeRecordingRef.current[0]!;
        // The producer counter proves an unobserved wrap across a new admission.
        // Its missing occurrence cannot be repaired by a later forward snapshot.
        hardware.nativeWraps += 1;
        hardware.nativeAdmissionSerial += 1;
        await tick();
        await advanceUntil(() => transportStore.value?.isRecording === false);
        await recordingLifecycle.waitForCommits();
        expect(hardware.flushes).toBe(1);
        const clip = recordedClips()[0]!;
        expect(clip).toMatchObject({ id: clipId, startBeat: 0, muted: true, audioOffsetBeats: 0 });
        const media = audioBufferCache.get(clip.audioBufferId!)!;
        expect(media).toBe(hardware.buffer);
        expect(media.length).toBeGreaterThan(0);
        expect(media.getChannelData(0)[0]).toBe(0);
        expect(media.getChannelData(0)[media.length - 1]).toBe(media.length - 1);
        expect(lane().takes).toHaveLength(1);
        expect(lane().takes[0]).not.toHaveProperty('passSourceEndSeconds');
        expect(notifyUser).toHaveBeenCalledWith(
            'Audio kept as a muted recording. Align it before playback, then save your project.',
            'warning'
        );
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(recordedClips()).toEqual([]);
        await redo();
        expect(recordedClips()).toEqual([clip]);
        expectProjectProjection();
    });
    it.each(['manual', 'punch'] as const)(
        '%s Stop retains full muted PCM after forecast-only native projection stays pending',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeCursorBeat = (now) => 8 + (now - 51) * 2;
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 8 });
            playheadClockRef.beat = 8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 8;
            if (route === 'punch') {
                transportStore.set({ ...transportStore.value!, isPlaying: false });
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 11 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
                transportStore.set({ ...transportStore.value!, isPlaying: true });
            }
            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            startPlayheadScheduler();
            if (route === 'manual') {
                await startManualRecordingAndWait();
            } else {
                await advanceUntil(() => hardware.starts === 1);
            }
            const clipId = activeRecordingRef.current[0]!;
            hardware.forwardAuthorized = false;
            await tick();
            const expectPunchStopDeferred = (): void => {
                expect(transportStore.value?.isRecording).toBe(true);
                expect(hardware.flushes).toBe(0);
            };
            if (route === 'punch') {
                await advanceUntil(() => hardware.now >= 52);
                expectPunchStopDeferred();
            } else {
                hardware.now = 51.25;
            }
            await stopPlayback();
            const clip = recordedClips()[0]!;
            expect(clip).toMatchObject({ id: clipId, startBeat: 0, muted: true, audioOffsetBeats: 0 });
            const media = audioBufferCache.get(clip.audioBufferId!)!;
            expect(media).toBe(hardware.buffer);
            expect(media.length).toBeGreaterThan(0);
            expect(media.getChannelData(0)[0]).toBe(0);
            expect(media.getChannelData(0)[media.length - 1]).toBe(media.length - 1);
            expect(lane().takes).toHaveLength(1);
            expect(lane().takes[0]).not.toHaveProperty('passSourceEndSeconds');
            expect(notifyUser).toHaveBeenCalledWith(
                'Audio kept as a muted recording. Align it before playback, then save your project.',
                'warning'
            );
            expect(undoHistoryStore.value!.past).toHaveLength(1);
            expectProjectProjection();
        }
    );
});
