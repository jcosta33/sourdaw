import '../../../__tests__/punchLoopCapturePlacementHardware';

import { clone as cloneAutomergeDoc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { discardRecording, resolveClipsWithComping, stageRecordingTake } from '#/modules/Arrangement/useCases';
import { registeredParameterChase } from '#/modules/AudioEngine/ports';
import {
    configureOfflineMidiEventProjection,
    configureOfflinePpqEndpointProjection,
    renderTrackSubgraphOffline,
} from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc, replaceCrdtDoc } from '#/modules/CrdtDocument/useCases';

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
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { projectPpqEndpoints } from '../../projectPpqEndpoints';
import { resolveTempoAtBeat } from '../../tempoMap/resolveTempoAtBeat';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it('leaves a same-ID fork unchanged while the outgoing writer crosses a sounded loop wrap', async () => {
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 50;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await tick();
        flushAutomergeStorageWrites();
        const clipId = activeRecordingRef.current[0]!;
        const takeIds = lane().takes.map((take) => take.id);
        replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
        expect(recordedClips().map((clip) => clip.id)).toEqual([clipId]);
        expect(lane().takes.map((take) => take.id)).toEqual(takeIds);
        const successorDocument = JSON.stringify(getCrdtDoc('root'));
        const successorTracks = structuredClone(trackStore.value);
        const successorTakes = structuredClone(takeLaneStore.value);
        const history = structuredClone(undoHistoryStore.value);
        const wraps = playheadWrapCountRef.current;

        await advanceUntil(() => playheadWrapCountRef.current > wraps && playheadPositionRef.current >= 8.25);
        flushAutomergeStorageWrites();

        expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
        expect(trackStore.value).toEqual(successorTracks);
        expect(takeLaneStore.value).toEqual(successorTakes);
        expect(undoHistoryStore.value).toEqual(history);
        await stopPlayback();
        expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
        expect(trackStore.value).toEqual(successorTracks);
        expect(takeLaneStore.value).toEqual(successorTakes);
        expect(undoHistoryStore.value).toEqual(history);
    });
    it.each(['manual', 'automatic'] as const)(
        'refuses undated native PCM after root replacement retains the original clip and take IDs (%s)',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeTimingUnavailable = true;
            hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 10;
            if (route === 'manual') {
                toggleRecording();
            } else {
                transportStore.set({
                    ...transportStore.value!,
                    punchInEnabled: true,
                    punchInBeat: 10,
                    punchOutBeat: 11.5,
                });
                startPlayheadScheduler();
                await tick(0);
            }
            await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            const clipId = activeRecordingRef.current[0]!;
            const takeId = lane().takes[0]!.id;
            let releaseFlush = () => {};
            hardware.flushGate = new Promise<void>((resolve) => {
                releaseFlush = resolve;
            });
            hardware.now = 51.25;
            const stopping = stopPlayback();
            await vi.waitFor(() => expect(hardware.flushes).toBe(1));
            flushAutomergeStorageWrites();
            replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
            expect(recordedClips().map((clip) => clip.id)).toEqual([clipId]);
            expect(lane().takes.map((take) => take.id)).toEqual([takeId]);
            const successorDocument = JSON.stringify(getCrdtDoc('root'));
            const successorTracks = structuredClone(trackStore.value);
            const successorTakes = structuredClone(takeLaneStore.value);
            const history = structuredClone(undoHistoryStore.value);
            const audio = await import('#/modules/AudioEngine/useCases');
            const arrangement = await import('#/modules/Arrangement/useCases');
            const cache = vi.spyOn(audio, 'cacheAudioBuffer');
            const recover = vi.spyOn(arrangement, 'prepareRecoveredRecording');
            const commit = vi.spyOn(arrangement, 'commitRecording');
            const discard = vi.spyOn(arrangement, 'discardRecording');
            releaseFlush();
            await stopping;

            expect(hardware.buffer!.length).toBe(12000);
            expect(hardware.buffer!.getChannelData(0)[11999]).toBe(11999);
            expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
            expect(trackStore.value).toEqual(successorTracks);
            expect(takeLaneStore.value).toEqual(successorTakes);
            expect(undoHistoryStore.value).toEqual(history);
            expect(cache).not.toHaveBeenCalled();
            expect(recover).not.toHaveBeenCalled();
            expect(commit).not.toHaveBeenCalled();
            expect(discard).not.toHaveBeenCalled();
            expect(recordingLifecycle.isClosingRecording()).toBe(false);
            const { notifyUser } = await import('#/utils/Notification/notifyUser');
            expect(notifyUser).toHaveBeenCalledWith(
                route === 'manual'
                    ? 'Recording stopped — the project switched branches while the take was finishing, so it was not kept.'
                    : 'Punch-in recording stopped — the take was not kept on this branch.',
                'warning'
            );
            expectProjectProjection();
        }
    );
    it('does not resurrect a retired capture owner when its first-frame history becomes readable at terminal', async () => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.hideFirstFrame = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 9.8 });
        playheadClockRef.beat = 9.8;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 9.8;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        const clipId = activeRecordingRef.current[0]!;
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 52.25);
        // No recording entry exists yet: use the real failed-capture retirement,
        // rather than dispatching an inverse detached from its owning history.
        expect(discardRecording(clipId)).toBe(true);
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expectProjectProjection();
        hardware.now = 52.5;
        await stopPlayback();
        expect(recordedClips()).toEqual([]);
        expect(takeLaneStore.value?.lanes).toEqual([]);
        expect(hardware.buffer!.length).toBe(72000);
        expect(hardware.buffer!.getChannelData(0)[71999]).toBe(71999);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expectProjectProjection();
    });
    it.each([
        { route: 'manual', peerSelected: false },
        { route: 'punch', peerSelected: true },
    ] as const)('$route keeps undated PCM as one muted recoverable gesture', async ({ route, peerSelected }) => {
        hardware.now = 51;
        hardware.latencySeconds = 0;
        hardware.nativeTimingUnavailable = true;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        if (route === 'punch') {
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
        }
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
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
        const takeId = lane().takes[0]!.id;
        stageRecordingTake({
            trackId: TRACK_ID,
            clipId,
            name: 'speculative',
            startBeat: 8,
            endBeat: 12,
            sourceOffsetBeats: 0,
        });
        const speculativeId = lane().takes.find((take) => take.name === 'speculative')!.id;
        const peer = {
            id: 'peer-take',
            clipId: 'base-clip',
            name: 'Peer comp',
            startBeat: 8,
            endBeat: 12,
            selected: peerSelected,
        };
        const peerRegion = { startBeat: 8, endBeat: 9, takeId: peer.id };
        takeLaneStore.set({
            lanes: takeLaneStore.value!.lanes.map((row) => ({
                ...row,
                takes: [
                    ...row.takes.map((take) => {
                        if (take.id === speculativeId) {
                            return { ...take, selected: true };
                        }
                        if (take.id === takeId) {
                            return { ...take, name: 'Original take renamed' };
                        }
                        return take;
                    }),
                    peer,
                ],
                activeCompRegions: [peerRegion, { startBeat: 10, endBeat: 11, takeId: speculativeId }],
            })),
        });
        hardware.now = 51.25;
        await stopPlayback();
        const recovery = recordedClips()[0]!;
        expect(recovery).toMatchObject({
            id: clipId,
            startBeat: 0,
            endBeat: 1,
            muted: true,
            audioOffsetBeats: 0,
            loopEnabled: false,
        });
        expect(recovery.name).toContain('align before playback');
        expect(lane().takes).toHaveLength(2);
        expect(lane().takes.find((take) => take.id === takeId)).toEqual({
            id: takeId,
            clipId,
            name: 'Original take renamed',
            startBeat: 0,
            endBeat: 1,
            selected: !peerSelected,
        });
        expect(lane().takes.find((take) => take.id === peer.id)).toEqual(peer);
        expect(lane().activeCompRegions).toEqual([peerRegion]);
        const length = Math.round((51.25 - hardware.zeroFrame / hardware.sampleRate) * hardware.sampleRate);
        expect(hardware.buffer!.length).toBe(length);
        expect(hardware.buffer!.getChannelData(0)[0]).toBe(0);
        expect(hardware.buffer!.getChannelData(0)[length - 1]).toBe(length - 1);
        expect(recordingLifecycle.isClosingRecording()).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(recordedClips()).toHaveLength(0);
        expect(lane().takes).toEqual([peer]);
        await redo();
        expect(recordedClips()[0]).toEqual(recovery);
        expect(lane().takes.find((take) => take.id === takeId)?.clipId).toBe(clipId);
        expect(lane().activeCompRegions).toEqual([peerRegion]);
        expectProjectProjection();
    });
    it.each([
        { route: 'manual', carrier: 'ahead', browserBeat: 9.8 },
        { route: 'manual', carrier: 'behind', browserBeat: 10.2 },
        { route: 'punch', carrier: 'ahead', browserBeat: 9.8 },
        { route: 'punch', carrier: 'behind', browserBeat: 10.2 },
        { route: 'manual', carrier: 'cached by 50ms', browserBeat: 10, lag: 0.05 },
        { route: 'punch', carrier: 'cached by 50ms', browserBeat: 10, lag: 0.05 },
        { route: 'manual', carrier: 'cached by 5ms', browserBeat: 10, lag: 0.005 },
        { route: 'punch', carrier: 'cached by 150ms', browserBeat: 10, lag: 0.15 },
        { route: 'manual', carrier: 'compensated output', browserBeat: 10, compensated: true },
    ])(
        'keeps one $route audible native pass boundary when the carrier is $carrier of the browser',
        async ({ route, browserBeat, lag = 0, compensated = false }) => {
            hardware.captureLag = lag;
            hardware.latencySeconds = compensated ? 0.02 : 0;
            hardware.outputLatency = compensated ? 0.03 : 0;
            hardware.trackLatency = compensated ? 0.01 : 0;
            hardware.outputContextOffset = compensated ? -0.05 : 0;
            hardware.nativeSampleOffset = compensated ? -0.1 : 0;
            hardware.now = compensated ? 51.05 : 51;
            const nativeStart = hardware.now;
            hardware.nativeCursorBeat = (now) => {
                const sample = now < 51.5 ? now : Math.max(hardware.previousNativeSampleSeconds, now - lag);
                return 8 + ((2 + (sample - nativeStart) * 2) % 4);
            };
            setGestureClockSource({
                getAudioTimeSeconds: () => hardware.now,
                readNativeCursorBeats: () => hardware.nativeCursorBeat?.(hardware.now) ?? null,
            });
            if (route === 'punch') {
                await executeAppAction({ type: 'setPunchIn', payload: { beat: 9 } }, { skipUndo: true });
                await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
                await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            }
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: browserBeat });
            playheadPositionRef.current = browserBeat;
            playheadClockRef.beat = browserBeat;
            playheadClockRef.audioTimeSeconds = 51;

            const startManualRecordingAndWait = async (): Promise<void> => {
                toggleRecording();
                await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
            };
            if (route === 'manual') {
                await startManualRecordingAndWait();
            }
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            // Independent output-presentation fixture: Cseam=51.9, raw F0=51.05,
            // and L=.02+.03+.01. The second pass must enter PCM at .91s/43680.
            const expectedBoundary = compensated ? 0.91 : 52 - hardware.zeroFrame / hardware.sampleRate;
            const incomingDuration = compensated ? 0.29 : 0.25;
            const incomingEndBeat = compensated ? 8.58 : 8.5;
            const expectedFirstFrame = Math.round(expectedBoundary * hardware.sampleRate);
            await advanceUntil(() => hardware.now >= 52.1875);
            hardware.now = 52.25;
            await stopPlayback();

            const placed = lane().takes.filter((take) => take.passDepthSeconds !== undefined);
            expect(placed).toHaveLength(2);
            const first = placed.find((take) => take.sourceOffsetBeats === 0)!;
            const second = placed.find((take) => take.id !== first.id)!;
            expect(first.passDepthSeconds).toBeCloseTo(0, 10);
            let expectedStartBeat = route === 'manual' ? 10 : 10.125;
            let expectedZeroFrame = route === 'manual' ? 2448000 : 2451000;
            if (compensated) {
                expectedStartBeat = 10.18;
                expectedZeroFrame = 2450400;
            }
            expect(first.startBeat).toBeCloseTo(expectedStartBeat, 10);
            expect(first.endBeat).toBeCloseTo(12, 10);
            expect(first.passSourceEndSeconds).toBeCloseTo(expectedBoundary, 10);
            expect(second.passDepthSeconds).toBeCloseTo(expectedBoundary, 10);
            expect(second.passSourceEndSeconds).toBeCloseTo(expectedBoundary + incomingDuration, 10);
            expect(second.startBeat).toBe(8);
            expect(second.endBeat).toBeCloseTo(incomingEndBeat, 10);
            expect(hardware.zeroFrame).toBe(expectedZeroFrame);
            const incomingFrames = compensated ? 13920 : 12000;
            expect(hardware.buffer?.length).toBe(expectedFirstFrame + incomingFrames);
            await executeAppAction({
                type: 'setCompRegion',
                payload: { trackId: TRACK_ID, takeId: second.id, startBeat: 8, endBeat: incomingEndBeat },
            });
            const selected = resolveClipsWithComping(TRACK_ID, recordedClips()).find(
                (clip) => clip.regionStartBeat === 8
            )!;
            expect(selected).toBeDefined();
            expect((selected.audioOffsetBeats ?? 0) / 2).toBeCloseTo(expectedBoundary, 10);
            const { scheduleAudioClips } = await vi.importActual<typeof import('../../scheduling/scheduleAudioClips')>(
                '../../scheduling/scheduleAudioClips'
            );
            hardware.sourceStarts = [];
            scheduleAudioClips(8, incomingEndBeat, 8, new Set(), new Set(), [], {
                ...transportStore.value!,
                isLooping: false,
            });
            const source = hardware.sourceStarts.find(
                (entry) => Math.abs(entry.sourceSeconds - expectedBoundary) < 1e-9
            )!;
            expect(source).toBeDefined();
            expect(source.durationSeconds).toBeCloseTo(incomingDuration, 10);
            const firstFrame = Math.round(source.sourceSeconds * hardware.sampleRate);
            const endFrame = Math.round((source.sourceSeconds + source.durationSeconds) * hardware.sampleRate);
            expect(firstFrame).toBe(expectedFirstFrame);
            expect(endFrame).toBe(expectedFirstFrame + incomingFrames);
            expect(hardware.buffer!.getChannelData(0)[firstFrame]).toBe(expectedFirstFrame);
            expect(hardware.buffer!.getChannelData(0)[endFrame - 1]).toBe(expectedFirstFrame + incomingFrames - 1);
            expect(endFrame).toBe(hardware.buffer!.length);
            // Public bounce route runs the real offline comp resolver and playback
            // projector. The context records the source commands, not rendered DSP.
            const offlineStarts: { sourceSeconds: number; durationSeconds: number; buffer: AudioBuffer | null }[] = [];
            const node = () => ({
                connect: () => {},
                disconnect: () => {},
                gain: {
                    value: 1,
                    setValueAtTime: () => {},
                    linearRampToValueAtTime: () => {},
                    cancelScheduledValues: () => {},
                },
                pan: { value: 0 },
            });
            vi.stubGlobal(
                'OfflineAudioContext',
                class {
                    sampleRate = hardware.sampleRate;
                    currentTime = 0;
                    destination = node();
                    createGain = node;
                    createStereoPanner = node;
                    createBufferSource() {
                        return {
                            ...node(),
                            buffer: null as AudioBuffer | null,
                            playbackRate: { value: 1 },
                            start(_when: number, sourceSeconds: number, durationSeconds: number) {
                                offlineStarts.push({ sourceSeconds, durationSeconds, buffer: this.buffer });
                            },
                            stop: () => {},
                        };
                    }
                    startRendering = () => Promise.resolve(hardware.buffer!);
                }
            );
            configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
            registeredParameterChase.fill(() => []);
            configureOfflineMidiEventProjection({
                createProjector: () => () => [],
                selectProbability: () => true,
                createChordPitchProjector:
                    () =>
                    ({ pitch }) =>
                        pitch,
                evaluateAutomationValue: () => null,
            });
            await renderTrackSubgraphOffline({
                targetTrackId: TRACK_ID,
                renderTracks: trackStore.value!.tracks,
                startBeat: 0,
                endBeat: incomingEndBeat,
                includeAutomation: false,
            });
            expect(offlineStarts).toHaveLength(1);
            expect(offlineStarts[0]!.sourceSeconds).toBeCloseTo(source.sourceSeconds, 10);
            expect(
                offlineStarts[0]!.durationSeconds,
                JSON.stringify({
                    first,
                    second,
                    clip: recordedClips()[0],
                    source,
                    offline: offlineStarts[0],
                    firstFrame,
                    endFrame,
                    pcmFrames: hardware.buffer!.length,
                })
            ).toBeCloseTo(source.durationSeconds, 10);
            expect(offlineStarts[0]!.buffer!.getChannelData(0)[firstFrame]).toBe(expectedFirstFrame);
            expect(offlineStarts[0]!.buffer!.getChannelData(0)[endFrame - 1]).toBe(
                expectedFirstFrame + incomingFrames - 1
            );
            expectProjectProjection();
        }
    );
    it('keeps the closing owner’s dated passes when timing disappears and a successor rolls during flush', async () => {
        hardware.latencySeconds = 0;
        hardware.now = 51;
        hardware.nativeCursorBeat = (now) => 8 + ((2 + (now - 51) * 2) % 4);
        transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
        playheadClockRef.beat = 10;
        playheadClockRef.audioTimeSeconds = 51;
        playheadPositionRef.current = 10;
        toggleRecording();
        await vi.waitFor(() => expect(activeRecordingRef.current).toHaveLength(1));
        startPlayheadScheduler();
        await advanceUntil(() => hardware.now >= 52.125);
        let releaseFlush = () => {};
        hardware.flushGate = new Promise<void>((resolve) => {
            releaseFlush = resolve;
        });
        hardware.nativeTimingUnavailable = true;
        hardware.now = 52.25;
        const closing = stopPlayback();
        await vi.waitFor(() => expect(hardware.flushes).toBe(1));
        expect(recordingLifecycle.isClosingRecording()).toBe(true);
        hardware.nativeCursorBeat = () => 9.5;
        await startPlayback();
        const successorGeneration = schedulerSession.generation;
        hardware.now = 52.75;
        releaseFlush();
        await closing;
        expect(schedulerSession.generation).toBe(successorGeneration);
        expect(transportStore.value?.isPlaying).toBe(true);
        const passes = lane()
            .takes.filter((take) => take.passDepthSeconds !== undefined)
            .sort((left, right) => left.passDepthSeconds! - right.passDepthSeconds!);
        expect(passes).toHaveLength(2);
        expect(passes[0]).toMatchObject({ passDepthSeconds: 0, passSourceEndSeconds: 1 });
        expect(passes[1]).toMatchObject({ passDepthSeconds: 1, passSourceEndSeconds: 1.25 });
        expect(hardware.buffer!.length).toBe(60000);
        expect(hardware.buffer!.getChannelData(0)[59999]).toBe(59999);
        const { notifyUser } = await import('#/utils/Notification/notifyUser');
        expect(
            vi.mocked(notifyUser).mock.calls.filter(([message]) => message.includes('timing could not be verified'))
        ).toHaveLength(1);
        expectProjectProjection();
    });
    it.each(['tempo', 'future tempo', 'loop only'] as const)(
        'keeps the native owned occurrence through %s adoption',
        async (route) => {
            hardware.now = 51;
            hardware.latencySeconds = 0;
            hardware.nativeCursorBeat = (now) => 10 + (now - 51) * 2;
            await executeAppAction(
                { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } },
                { skipUndo: true }
            );
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: 14 } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            transportStore.set({ ...transportStore.value!, isPlaying: true, playheadPosition: 10 });
            playheadClockRef.beat = 10;
            playheadClockRef.audioTimeSeconds = 51;
            playheadPositionRef.current = 10;
            startPlayheadScheduler();
            await advanceUntil(() => hardware.starts === 1);
            const original = schedulerSession.automaticPunch?.read();
            if (original?.status !== 'bounded') {
                throw new Error('Missing native admitted out');
            }
            const expectNativePunchBoundPreserved = (): void => {
                const bound = schedulerSession.automaticPunch?.read();
                expect(bound?.status === 'bounded' && bound.ending.contextSeconds).toBeCloseTo(
                    original.ending.contextSeconds,
                    10
                );
            };
            await advanceUntil(() => hardware.now >= 51.5);
            let soundedOut = original.ending.contextSeconds;
            if (route === 'loop only') {
                await executeAppAction(
                    { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 12 } },
                    { skipUndo: true }
                );
                hardware.nativeCursorBeat = (now) => (now < 52 ? 10 + (now - 51) * 2 : 8 + (((now - 52) * 2) % 4));
            } else {
                const adopted = route === 'future tempo' ? 51.75 : hardware.now;
                const adoptedBeat = 10 + (adopted - 51) * 2;
                hardware.nativeCursorBeat = (now) =>
                    now < adopted ? 10 + (now - 51) * 2 : adoptedBeat + now - adopted;
                hardware.nativePresentationLead = route === 'future tempo' ? 0.25 : 0;
                await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } }, { skipUndo: true });
                soundedOut = adopted + 14 - adoptedBeat;
            }
            await tick();
            if (route === 'future tempo' || route === 'loop only') {
                expectNativePunchBoundPreserved();
            }
            await advanceUntil(() => hardware.flushes === 1);
            await recordingLifecycle.waitForCommits();
            const lastRequired = Math.round(soundedOut * hardware.sampleRate) - hardware.zeroFrame - 1;
            expect(hardware.buffer!.getChannelData(0)[lastRequired]).toBe(lastRequired);
            expect(hardware.buffer!.length).toBeLessThan(
                Math.round((soundedOut + TICK_SECONDS * 2) * hardware.sampleRate) - hardware.zeroFrame
            );
            expect(recordedClips()[0]!.muted).toBe(false);
            expectProjectProjection();
        }
    );
});
