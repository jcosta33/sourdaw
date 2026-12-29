import '../../../__tests__/punchLoopCapturePlacementHardware';

import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { activeRecordingRef } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    tick,
    advanceUntil,
    lane,
    recordedClips,
    expectProjectProjection,
    reloadSavedRecordingGeometryWithLiveHistory,
    type Project,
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

    const recoveredPlacement = { muted: true, endBeat: 1.75, audioOffsetBeats: 0 };

    it('keeps pending native PCM until dated admission, without a provisional browser origin', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeTimingUnavailable = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 9.8;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0];
        const originalTake = lane().takes[0]!.id;
        startPlayheadScheduler();
        await tick(0.125);
        hardware.nativeTimingUnavailable = false;
        await tick(0.125);
        hardware.now = 51.5;
        await stopPlayback();
        expect(recordedClips()[0]).toMatchObject({ id: clipId, startBeat: 10, endBeat: 11, muted: false });
        expect(lane().takes[0]!.id).toBe(originalTake);
        expect(hardware.buffer!.length).toBe(24000);
        expect(hardware.buffer!.getChannelData(0)[23999]).toBe(23999);
        expectProjectProjection();
    });
    it.each([
        { route: 'manual', recoversAt: 52.25, boundaries: 1 },
        { route: 'punch', recoversAt: 52.25, boundaries: 1 },
        { route: 'manual', recoversAt: 54.25, boundaries: 2 },
        { route: 'punch', recoversAt: 54.25, boundaries: 2 },
    ] as const)(
        '$route admits initial pending PCM after $boundaries sounded native wraps',
        async ({ route, recoversAt, boundaries }) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            if (route === 'manual') {
                await startManualRecordingAndWait();
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const clipId = activeRecordingRef.current[0]!;
            const originalTake = lane().takes[0]!.id;
            await advanceUntil(() => hardware.now >= recoversAt);
            hardware.nativeTimingUnavailable = false;
            await tick(0.0625);
            hardware.now = recoversAt + 0.25;
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(passes).toHaveLength(boundaries + 1);
            expect(lane().takes.some((take) => take.id === originalTake)).toBe(true);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(lane().takes.length);
            expect(recordedClips()[0]).toMatchObject({ id: clipId, muted: false });
            const firstEnd = 52 - hardware.zeroFrame / hardware.sampleRate;
            expect(passes[0]!.startBeat).toBeCloseTo(route === 'manual' ? 10 : 10.125, 10);
            expect(passes[0]!.passDepthSeconds).toBe(0);
            expect(passes[0]!.passSourceEndSeconds).toBeCloseTo(firstEnd, 10);
            for (let index = 1; index < passes.length; index++) {
                expect(passes[index]!.passDepthSeconds).toBeCloseTo(firstEnd + (index - 1) * 2, 10);
                expect(passes[index]!.passSourceEndSeconds).toBeCloseTo(
                    index === boundaries ? hardware.buffer!.duration : firstEnd + index * 2,
                    10
                );
            }
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            expectProjectProjection();
        }
    );
    it.each([1, 3])(
        'retains %s native wraps when initial dating and the first-frame publication arrive separately',
        async (wraps) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.drainSeconds = 0.5;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.5);
            hardware.nativeTimingUnavailable = false;
            const lastSeam = 52 + (wraps - 1) * 2;
            await advanceUntil(() => hardware.now >= lastSeam + 0.25);
            hardware.now = lastSeam + 0.375;
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(recordedClips()[0]!.id).toBe(clipId);
            expect(lane().takes.some((take) => take.id === originalTakeId)).toBe(true);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(lane().takes.length);
            expect(passes).toHaveLength(wraps + 1);
            const terminalSourceEnd = lastSeam + 0.375 - 51;
            expect(hardware.buffer!.length).toBe(Math.round((terminalSourceEnd + 0.5) * hardware.sampleRate));
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            for (let index = 0; index < passes.length; index++) {
                const take = passes[index]!;
                const sourceStart = index === 0 ? 0 : 1 + (index - 1) * 2;
                const sourceEnd = index === wraps ? terminalSourceEnd : 1 + index * 2;
                expect(take.passDepthSeconds).toBe(sourceStart);
                expect(take.passSourceEndSeconds).toBe(sourceEnd);
                await executeAppAction(
                    {
                        type: 'setCompRegion',
                        payload: {
                            trackId: TRACK_ID,
                            takeId: take.id,
                            startBeat: take.startBeat,
                            endBeat: take.endBeat,
                        },
                    },
                    { skipUndo: true }
                );
                hardware.sourceStarts = [];
                scheduleAudioClips(take.startBeat, take.endBeat, take.startBeat, new Set(), new Set(), [], {
                    ...transportStore.value!,
                    isLooping: false,
                });
                expect(hardware.sourceStarts[0]!.sourceSeconds).toBe(sourceStart);
                expect(hardware.sourceStarts[0]!.durationSeconds).toBe(sourceEnd - sourceStart);
                expect(hardware.buffer!.getChannelData(0)[Math.round(sourceStart * hardware.sampleRate)]).toBe(
                    Math.round(sourceStart * hardware.sampleRate)
                );
            }
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        }
    );
    it.each(['manual', 'punch'] as const)(
        '%s materializes a sounded wrap when its first native date and sample zero arrive after that wrap',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.drainSeconds = 0.5;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            if (route === 'manual') {
                await startManualRecordingAndWait();
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            await advanceUntil(() => hardware.now >= 52.25);
            hardware.nativeTimingUnavailable = false;
            await tick();
            // Re-observing this native occurrence cannot create another pass.
            await tick(0);
            hardware.now = 52.5;
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            const firstEnd = 52 - hardware.zeroFrame / 48000;
            const terminalEnd = 52.5 - hardware.zeroFrame / 48000;
            expect(recordedClips()[0]).toMatchObject({ id: clipId, muted: false });
            expect(lane().takes.some((take) => take.id === originalTakeId)).toBe(true);
            expect(passes).toHaveLength(2);
            expect(passes[0]).toMatchObject({ passDepthSeconds: 0, passSourceEndSeconds: firstEnd });
            expect(passes[1]).toMatchObject({
                startBeat: 8,
                passDepthSeconds: firstEnd,
                passSourceEndSeconds: terminalEnd,
            });
            expect(hardware.buffer!.length).toBe(Math.round((terminalEnd + 0.5) * 48000));
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            await executeAppAction(
                {
                    type: 'setCompRegion',
                    payload: {
                        trackId: TRACK_ID,
                        takeId: passes[1]!.id,
                        startBeat: 8,
                        endBeat: 9,
                    },
                },
                { skipUndo: true }
            );
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(8, 9, 8, new Set(), new Set(), [], { ...transportStore.value!, isLooping: false });
            const incomingSources = hardware.sourceStarts.filter((source) => source.sourceSeconds === firstEnd);
            expect(incomingSources, JSON.stringify(hardware.sourceStarts)).toHaveLength(1);
            expect(incomingSources[0]!.contextSeconds).toBe(hardware.now);
            for (const adjacent of hardware.sourceStarts.filter((source) => source !== incomingSources[0])) {
                expect(adjacent.contextSeconds).toBeGreaterThanOrEqual(hardware.now + 0.5);
            }
            expect(incomingSources[0]!.sourceSeconds).toBe(firstEnd);
            expect(incomingSources[0]!.durationSeconds).toBe(0.5);
            expect(hardware.buffer!.getChannelData(0)[Math.round(firstEnd * 48000)]).toBe(Math.round(firstEnd * 48000));
            expect(hardware.buffer!.getChannelData(0)[Math.round(terminalEnd * 48000) - 1]).toBe(
                Math.round(terminalEnd * 48000) - 1
            );
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const clip = recordedClips()[0];
            await undo();
            expect(recordedClips()).toHaveLength(0);
            await redo();
            expect(recordedClips()[0]).toEqual(clip);
            expectProjectProjection();
        }
    );
    it.each([
        { case: 'beyond the last date with local output timing', lastDate: 51.625, localTiming: true, muted: true },
        { case: 'beyond the last date without local output timing', lastDate: 51.625, localTiming: false, muted: true },
        { case: 'within the last date without local output timing', lastDate: 52, localTiming: false, muted: false },
    ])('closes Stop $case after native presentation stamps disappear', async ({ lastDate, localTiming, muted }) => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const ensureDurable = vi.spyOn(audioBufferCache, 'ensureDurable');
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
        transportStore.set({ ...transportStore.value!, isLooping: false, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0]!;
        startPlayheadScheduler();
        hardware.now = 51.625;
        hardware.nativePresentationLead = lastDate - hardware.now;
        expect(recordingLifecycle.readNativeCaptureClock()).toMatchObject({
            carrier: 'native',
            status: 'available',
            snapshot: { contextSeconds: lastDate },
        });

        hardware.nativeStampUnavailable = true;
        hardware.outputTimestampUnavailable = !localTiming;
        hardware.now = 51.875;
        await stopPlayback();

        const clip = recordedClips()[0]!;
        expect(clip).toMatchObject({ id: clipId, muted, startBeat: muted ? 0 : 10, endBeat: muted ? 1.75 : 11.75 });
        const pcm = audioBufferCache.get(clip.audioBufferId!);
        expect(pcm?.length).toBe(42000);
        expect(pcm?.getChannelData(0)[41999]).toBe(41999);
        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith(
            expect.stringContaining('timing could not be verified'),
            'warning'
        );
        const recoveryNotices = vi
            .mocked(notifyUser)
            .mock.calls.filter(([message]) => message.includes('kept as a muted recording'));
        expect(recoveryNotices).toHaveLength(muted ? 1 : 0);
        const expectedDurabilityCalls = muted ? [[[clip.audioBufferId], undefined]] : [];
        expect(ensureDurable.mock.calls).toEqual(expectedDurabilityCalls);
        const durableReceipt = expect.objectContaining({ status: 'durable' });
        const expectedDurabilityResults = muted ? [{ type: 'fulfilled', value: durableReceipt }] : [];
        expect(ensureDurable.mock.settledResults).toEqual(expectedDurabilityResults);
        expectProjectProjection();
    });
    it.each([
        { admission: 'dated', dating: 'lost', placement: recoveredPlacement },
        {
            admission: 'dated',
            dating: 'advancing',
            placement: { muted: false, endBeat: expect.closeTo(1.65, 10), audioOffsetBeats: expect.closeTo(0.1, 10) },
        },
        { admission: 'pending', dating: 'lost', placement: recoveredPlacement },
    ] as const)(
        'keeps a punch opened before beat zero ($admission at admission, $dating at Stop)',
        async ({ admission, dating, placement }) => {
            vi.stubGlobal('indexedDB', new IDBFactory());
            vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
            const ensureDurable = vi.spyOn(audioBufferCache, 'ensureDurable');
            hardware.now = 51;
            hardware.latencySeconds = 0.025;
            // Native has rendered beat zero, but it is still 25 ms from presentation.
            hardware.nativeTimingUnavailable = admission === 'pending';
            hardware.nativePresentationLead = 0.025;
            hardware.nativeCursorBeat = (now) => Math.max(0, (now - 51.025) * 2);
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 0 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 4 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isLooping: false, isPlaying: true, playheadPosition: 0 });
            playheadClockRef.beat = 0;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 0;
            startPlayheadScheduler();
            await tick(0);
            expect(hardware.starts).toBe(1);
            expect(hardware.zeroFrame).toBe(51 * hardware.sampleRate);
            const clipId = activeRecordingRef.current[0]!;
            const rawTake = getCrdtDoc<Project>('root')
                ?.takeLanes.lanes.find((row) => row.trackId === TRACK_ID)
                ?.takes.find((take) => take.clipId === clipId);
            expect(rawTake).toBeDefined();

            hardware.now = 51.375;
            hardware.nativeTimingUnavailable = false;
            if (admission === 'pending') {
                await tick(0);
            }
            flushAutomergeStorageWrites();
            expect(lane().takes).toMatchObject([{ id: rawTake!.id, clipId, startBeat: 0, endBeat: 0 }]);
            expect(recordingLifecycle.readNativeCaptureClock()).toMatchObject({
                carrier: 'native',
                status: 'available',
                snapshot: { contextSeconds: 51.4 },
            });
            hardware.nativeStampUnavailable = dating === 'lost';
            hardware.now = 51.875;
            await stopPlayback();

            const clip = recordedClips()[0]!;
            expect(clip).toMatchObject({ id: clipId, startBeat: 0, ...placement });
            expect(clip.audioBufferId).toEqual(expect.any(String));
            const pcm = audioBufferCache.get(clip.audioBufferId!);
            expect(pcm).toBe(hardware.buffer);
            expect(pcm?.length).toBe(42000);
            expect(pcm?.getChannelData(0)[0]).toBe(0);
            expect(pcm?.getChannelData(0)[41999]).toBe(41999);
            expect(lane().takes).toEqual([
                { id: rawTake!.id, clipId, name: 'Take 1', startBeat: 0, endBeat: clip.endBeat, selected: false },
            ]);
            const recoveryNotices = vi
                .mocked(notifyUser)
                .mock.calls.filter(([message]) => message.includes('kept as a muted recording'));
            const recoveryNotice = [
                'Audio kept as a muted recording. Align it before playback, then save your project.',
                'warning',
            ];
            const expectedNotices = placement.muted ? [recoveryNotice] : [];
            expect(recoveryNotices).toEqual(expectedNotices);
            const expectedDurabilityCalls = placement.muted ? [[[clip.audioBufferId], undefined]] : [];
            expect(ensureDurable.mock.calls).toEqual(expectedDurabilityCalls);
            const durableReceipt = expect.objectContaining({ status: 'durable' });
            const expectedDurabilityResults = placement.muted ? [{ type: 'fulfilled', value: durableReceipt }] : [];
            expect(ensureDurable.mock.settledResults).toEqual(expectedDurabilityResults);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
            reloadSavedRecordingGeometryWithLiveHistory();
            expect(recordedClips()).toEqual([clip]);
        }
    );
    it('keeps full PCM muted when only a later edited epoch can be dated', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeStampUnavailable = true;
        hardware.hideFirstFrame = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 9.8;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0]!;
        const originalTakeId = lane().takes[0]!.id;
        startPlayheadScheduler();
        await tick(0.25);
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 9, endBeat: 12 } }, { skipUndo: true });
        hardware.nativeStampUnavailable = false;
        await tick();
        hardware.now = 51.5;
        await stopPlayback();
        expect(recordedClips()[0]).toMatchObject({
            id: clipId,
            startBeat: 0,
            endBeat: 1,
            muted: true,
            audioOffsetBeats: 0,
        });
        expect(lane().takes).toHaveLength(1);
        expect(lane().takes[0]).toMatchObject({ id: originalTakeId, startBeat: 0, endBeat: 1 });
        expect(lane().takes[0]).not.toHaveProperty('passDepthSeconds');
        expect(hardware.buffer!.length).toBe(24000);
        expect(hardware.buffer!.getChannelData(0)[23999]).toBe(23999);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expectProjectProjection();
    });
    it.each(['loop edit', 'locate'] as const)(
        'materializes retained native geometry across a %s after sample zero but before its publication',
        async (change) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            toggleRecording();
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.now >= 51.5);
            hardware.nativeTimingUnavailable = false;
            await advanceUntil(() => hardware.now >= 52.25);
            if (change === 'loop edit') {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 9, endBeat: 12 } },
                    { skipUndo: true }
                );
                hardware.nativeCursorBeat = (now) => (now < 54 ? 8 + (now - 52) * 2 : 9 + (((now - 54) * 2) % 3));
                await tick(0);
                await advanceUntil(() => hardware.now >= 54.25);
                hardware.now = 54.375;
            } else {
                hardware.followJump = 10;
                await tick(0);
                hardware.followJump = null;
                hardware.nativeCursorBeat = (now) => 10 + (now - 52.25) * 2;
                await tick();
                hardware.now = 52.75;
            }
            await stopPlayback();
            const passes = lane()
                .takes.filter((take) => take.passDepthSeconds !== undefined)
                .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
            expect(passes).toHaveLength(3);
            let expectedIntervals = [
                [0, 1],
                [1, 3],
                [3, 3.375],
            ];
            if (change === 'locate') {
                expectedIntervals = [
                    [0, 1],
                    [1, 1.25],
                    [1.25, 1.75],
                ];
            }
            expect(passes.map((take) => [take.passDepthSeconds, take.passSourceEndSeconds])).toEqual(expectedIntervals);
            expect(passes.map((take) => take.startBeat)).toEqual(change === 'loop edit' ? [10, 8, 9] : [10, 8, 10]);
            expect(recordedClips()[0]).toMatchObject({ id: clipId, muted: false });
            expect(lane().takes.some((take) => take.id === originalTakeId)).toBe(true);
            expect(new Set(lane().takes.map((take) => take.id)).size).toBe(3);
            expect(hardware.buffer!.length).toBe((change === 'loop edit' ? 3.375 : 1.75) * 48000);
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expectProjectProjection();
        }
    );
    it.each(['manual', 'punch'] as const)(
        '%s retains its ending when native dating arrives before a first-frame publication held through terminal',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.hideFirstFrame = true;
            hardware.drainSeconds = 0.5;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.5 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
            playheadClockRef.beat = 9.8;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 9.8;
            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            const expectPunchDatingPending = (): void => {
                expect(hardware.flushes).toBe(0);
                expect(transportStore.value?.isRecording).toBe(true);
            };
            if (route === 'manual') {
                await startManualRecordingAndWait();
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const clipId = activeRecordingRef.current[0]!;
            const originalTakeId = lane().takes[0]!.id;
            hardware.nativeTimingUnavailable = false;
            if (route === 'punch') {
                await advanceUntil(() => hardware.now >= 51.9);
                expectPunchDatingPending();
            } else {
                await advanceUntil(() => hardware.now >= 51.75);
                hardware.now = 51.9;
            }
            await stopPlayback();
            const clip = recordedClips()[0]!;
            const startBeat = route === 'manual' ? 10 : 10.125;
            const endBeat = route === 'manual' ? 11.8 : 11.5;
            expect(clip).toMatchObject({ id: clipId, muted: false });
            expect(clip.startBeat).toBeCloseTo(startBeat, 10);
            expect(clip.endBeat).toBeCloseTo(endBeat, 10);
            expect(lane().takes.map((take) => take.id)).toEqual([originalTakeId]);
            expect(hardware.buffer!.duration).toBeGreaterThan((endBeat - startBeat) / 2);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(startBeat, 12, startBeat, new Set(), new Set(), [], {
                ...transportStore.value!,
                isLooping: false,
            });
            expect(hardware.sourceStarts).toHaveLength(1);
            expect(hardware.sourceStarts[0]!.durationSeconds).toBeCloseTo((endBeat - startBeat) / 2, 10);
            expect(hardware.buffer!.getChannelData(0)[hardware.buffer!.length - 1]).toBe(hardware.buffer!.length - 1);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            await undo();
            expect(recordedClips()).toHaveLength(0);
            await redo();
            expect(recordedClips()[0]).toEqual(clip);
            expect(lane().takes.map((take) => take.id)).toEqual([originalTakeId]);
            expectProjectProjection();
        }
    );
});
