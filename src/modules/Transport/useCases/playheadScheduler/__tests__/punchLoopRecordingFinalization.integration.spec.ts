import '../../../__tests__/punchLoopCapturePlacementHardware';

import { getHeads, clone as cloneAutomergeDoc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    admitRecordingMidiExpression,
    admitRecordingMidiNoteOff,
    admitRecordingMidiNoteOn,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getRecordingMidiAdmission,
    recordingMidiSourceBeatAt,
    isRecordingMidiInputExcluded,
    retireRecordingMidiAdmission,
    takeOwnsRecordingRoot,
} from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import { getCrdtDoc, mutateCrdtDoc, registerCrdtStorageRuntime, replaceCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    captureEventPositionAt,
    projectMidiClipPlayback,
    isValidMidiNoteSnapshot,
    setMidiInputTrack,
    setRecordingMidiAdmissionPort,
    triggerLiveNoteOff,
    triggerLiveNoteOn,
} from '#/modules/MIDI/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    fillPunchLoopCapturePorts,
    resetPunchLoopCapturePlacement,
    teardownPunchLoopCapturePlacement,
    hardware,
    TRACK_ID,
    TICK_SECONDS,
    tick,
    advanceUntil,
    recordedClips,
    expectProjectProjection,
    reloadSavedRecordingGeometryWithLiveHistory,
    type Project,
} from '../../../__tests__/punchLoopCapturePlacementHarness';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { playheadPositionRef } from '../../../stores/playheadPositionRef';
import { playheadWrapCountRef } from '../../../stores/playheadWrapCountRef';
import { transportStore } from '../../../stores/transportStore';
import { recordingLifecycle } from '../../transportControls/recordingLifecycle';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopActiveRecording } from '../../transportControls/stopActiveRecording';
import { schedulerSession } from '../schedulerSession';
import { startPlayheadScheduler } from '../startPlayheadScheduler';

beforeEach(fillPunchLoopCapturePorts);

describe('punch audio capture loop placement', () => {
    beforeEach(resetPunchLoopCapturePlacement);

    afterEach(teardownPunchLoopCapturePlacement);

    it.each<{
        editOut: boolean;
        nativeCursor: boolean;
        latency: number;
        mixed: boolean;
        interleave: boolean;
        nearOut?: 'release' | 'held';
        openEnding?: 'manual' | 'reachable' | 'native-pending' | 'delayed-start';
        settlement?:
            | 'remove-before'
            | 'remove-after'
            | 'edit'
            | 'all-remove'
            | 'remove-abort'
            | 'replace'
            | 'ambiguous'
            | 'replace-before'
            | 'root-aba'
            | 'audio-failed'
            | 'unstarted'
            | 'recovery'
            | 'recovery-unsounded'
            | 'recovery-unsounded-stop';
    }>([
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0, mixed: false, interleave: false },
        { editOut: false, nativeCursor: true, latency: 0, mixed: false, interleave: false },
        { editOut: true, nativeCursor: true, latency: 0, mixed: false, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0.03, mixed: false, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0, mixed: true, interleave: false },
        { editOut: true, nativeCursor: false, latency: 0, mixed: true, interleave: true },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'remove-before' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'remove-after' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'edit' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: false, settlement: 'all-remove' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, settlement: 'all-remove' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'remove-abort' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'replace' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'ambiguous' },
        {
            editOut: false,
            nativeCursor: false,
            latency: 0,
            mixed: true,
            interleave: true,
            settlement: 'replace-before',
        },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: true, settlement: 'root-aba' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: false, settlement: 'audio-failed' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: true, interleave: false, settlement: 'unstarted' },
        { editOut: false, nativeCursor: true, latency: 0, mixed: true, interleave: false, settlement: 'recovery' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, nearOut: 'release' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, nearOut: 'held' },
        { editOut: false, nativeCursor: false, latency: 0.03, mixed: false, interleave: false, nearOut: 'release' },
        { editOut: false, nativeCursor: false, latency: 0.03, mixed: false, interleave: false, nearOut: 'held' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, openEnding: 'manual' },
        { editOut: false, nativeCursor: false, latency: 0, mixed: false, interleave: false, openEnding: 'reachable' },
        { editOut: false, nativeCursor: true, latency: 0, mixed: false, interleave: false, openEnding: 'manual' },
        { editOut: false, nativeCursor: true, latency: 0, mixed: false, interleave: false, openEnding: 'reachable' },
        {
            editOut: false,
            nativeCursor: true,
            latency: 0,
            mixed: false,
            interleave: false,
            openEnding: 'native-pending',
        },
        {
            editOut: false,
            nativeCursor: false,
            latency: 0,
            mixed: true,
            interleave: false,
            openEnding: 'delayed-start',
        },
        {
            editOut: false,
            nativeCursor: true,
            latency: 0,
            mixed: true,
            interleave: false,
            settlement: 'recovery-unsounded',
        },
        {
            editOut: false,
            nativeCursor: true,
            latency: 0,
            mixed: true,
            interleave: false,
            settlement: 'recovery-unsounded-stop',
        },
    ])(
        'seals a held MIDI note at the admitted automatic punch out with edited out=$editOut native=$nativeCursor latency=$latency mixed=$mixed interleave=$interleave settlement=$settlement near=$nearOut open=$openEnding',
        async ({ editOut, nativeCursor, latency, mixed, interleave, settlement, nearOut, openEnding }) => {
            const midiId = `held-punch-midi-${editOut}-${nativeCursor}-${latency}-${mixed}-${interleave}`;
            const terminalGate = interleave ? Promise.withResolvers<void>() : null;
            const initialReady = openEnding === 'delayed-start' ? Promise.withResolvers<void>() : null;
            let pendingPlayback: Promise<void> | null = null;
            let foreignEntryId: string | undefined;
            let successorDocument: string | null = null;
            const admittedOut = openEnding ? 14 : 11.03;
            let expectedRecoveryMidiEnd = admittedOut - 10;
            const isRecoverySettlement =
                settlement === 'recovery' ||
                settlement === 'recovery-unsounded' ||
                settlement === 'recovery-unsounded-stop';
            hardware.latencySeconds = latency;
            hardware.refuseCapture = settlement === 'unstarted';
            await executeAppAction(
                { type: 'armTrack', payload: { trackId: TRACK_ID, armed: mixed } },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'addTrack', payload: { id: midiId, kind: 'midi', name: 'Held punch MIDI' } },
                { skipUndo: true }
            );
            await executeAppAction({ type: 'armTrack', payload: { trackId: midiId, armed: true } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchIn', payload: { beat: 10 } }, { skipUndo: true });
            await executeAppAction({ type: 'setPunchOut', payload: { beat: admittedOut } }, { skipUndo: true });
            await executeAppAction({ type: 'togglePunch' }, { skipUndo: true });
            setRecordingMidiAdmissionPort({
                admitRecordingMidiNoteOn,
                admitRecordingMidiNoteOff,
                admitRecordingMidiExpression,
                findOpenRecordingMidiAdmission,
                findOpenRecordingMidiMemberAdmission,
                getRecordingMidiAdmission,
                retireRecordingMidiAdmission,
                takeOwnsRecordingRoot,
                recordingMidiSourceBeatAt,
                isRecordingMidiInputExcluded,
            });
            const audioEngine = readAudioEngine();
            const contextDescriptors = Object.getOwnPropertyDescriptors(audioEngine.context);
            const platform = createMockAudioContext();
            Object.defineProperties(audioEngine.context, Object.getOwnPropertyDescriptors(platform));
            Object.defineProperties(audioEngine.context, {
                currentTime: { configurable: true, get: () => hardware.now },
                baseLatency: { configurable: true, value: latency },
                outputLatency: { configurable: true, value: 0 },
            });
            setMidiInputTrack(midiId);
            try {
                const waitForRecordingStart = async (): Promise<void> => {
                    await vi.waitFor(() => expect(hardware.starts).toBe(1));
                };
                const waitForFirstFlush = async (): Promise<void> => {
                    await vi.waitFor(() => expect(hardware.flushes).toBe(1));
                };
                const expectPunchPending = (): void => {
                    expect(schedulerSession.automaticPunch?.read().status).toBe('pending');
                };
                const expectNoMidiAdmissions = (): void => {
                    expect(activeRecordingRef.midiAdmissions).toEqual([]);
                };
                const expectMidiInputExcluded = (): void => {
                    expect(isRecordingMidiInputExcluded(hardware.now, midiId)).toBe(true);
                };
                const expectCaptureAtBeat = (beat: number): void => {
                    expect(captureEventPositionAt({ audioTime: hardware.now }).beat).toBeCloseTo(beat, 10);
                };
                const expectNoMidiNotesForActiveClip = (): void => {
                    expect(midiStore.value!.notesByClipId[activeRecordingRef.current[0]!] ?? []).toEqual([]);
                };
                const expectNativeOnset = (onset: number | null): void => {
                    expect(onset).toBeCloseTo(10.5, 10);
                };
                const expectReachableClipEnd = (endBeat: number): void => {
                    expect(endBeat).toBe(14);
                };
                const expectNoRecordedClips = (): void => {
                    expect(recordedClips()).toEqual([]);
                };
                const expectRecordedClips = (expected: ReturnType<typeof recordedClips>): void => {
                    expect(recordedClips()).toEqual(expected);
                };
                const expectNoNotesForClip = (clipId: string): void => {
                    expect(midiStore.value!.notesByClipId[clipId] ?? []).toEqual([]);
                };
                const expectMidiNoteOnset = (noteStartBeat: number, onsetBeat: number, clipStartBeat: number): void => {
                    expect(noteStartBeat).toBeCloseTo(onsetBeat - clipStartBeat, 10);
                };
                const expectMidiLatencyOffset = (offset: number | undefined, latency: number): void => {
                    expect(offset).toBeCloseTo(latency * 2, 10);
                };
                const expectMidiNoteStartsAtZero = (noteStartBeat: number): void => {
                    expect(noteStartBeat).toBeCloseTo(0, 10);
                };
                const expectNearOutNote = (): void => {
                    expect(note.duration).toBeGreaterThan(0);
                    expect(isValidMidiNoteSnapshot(notes)).toBe(true);
                    const raw = getCrdtDoc<{ midi: NonNullable<typeof midiStore.value> }>('root')!;
                    expect(raw.midi.notesByClipId[clip.id]).toEqual(notes);
                    const exported = projectMidiClipPlayback({ notes, controlChanges: [], clip });
                    expect(exported.notes).toHaveLength(1);
                    expect(exported.notes[0]!.startBeat + exported.notes[0]!.duration).toBeLessThanOrEqual(
                        admittedOut + CLIP_LOOP_WINDOW_BEAT_TOLERANCE
                    );
                };
                const expectTerminalPresent = (terminal: typeof hardware.terminal): void => {
                    expect(terminal).not.toBeNull();
                };
                const expectRecoveryInsideLoop = (boundEnd: number, allowedEnd: number): void => {
                    expect(hardware.now).toBeGreaterThan(boundEnd);
                    expect(captureEventPositionAt({ audioTime: hardware.now }).beat).toBeLessThan(allowedEnd);
                };
                const expectRecoveredBeatBeforePunchOut = (beat: number, punchOut: number): void => {
                    expect(beat).toBeLessThan(punchOut);
                };
                const expectRecoveryStillOpen = (): void => {
                    expect(transportStore.value!.isRecording).toBe(true);
                    expect(hardware.flushes).toBe(0);
                };
                const expectAllRemoveSettlement = (): void => {
                    expect(transportStore.value!.isRecording).toBe(false);
                    expect(activeRecordingRef.current).toEqual([]);
                    expect(undoHistoryStore.value!.past).toHaveLength(mixed ? 2 : 1);
                    expect(trackStore.value!.tracks.flatMap((track) => track.clips)).toEqual([]);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toBeUndefined();
                    expect(takeLaneStore.value!.lanes).toEqual([]);
                    expectProjectProjection();
                };
                const expectRootAbaRolledBack = (): void => {
                    expect(JSON.stringify(getCrdtDoc('root'))).toBe(successorDocument);
                    expect(undoHistoryStore.value!.past).toEqual([]);
                    expect(notifyUser).toHaveBeenCalledWith(
                        'Recording stopped — the project switched branches while the take was landing, so it was not kept.',
                        'warning'
                    );
                };
                const expectRemoveAbortKept = (): void => {
                    expect(undoHistoryStore.value!.past).toHaveLength(2);
                    const groupIds = undoHistoryStore.value!.past.map((entry) => entry.groupId);
                    expect(groupIds[0]).toMatch(/^recording-/);
                    expect(new Set(groupIds).size).toBe(1);
                };
                const expectSingleUndoEntry = (): void => {
                    expect(undoHistoryStore.value?.past).toHaveLength(1);
                };
                const expectAudioOutCaptured = (audio: ReturnType<typeof recordedClips>[number]): void => {
                    expect(audio.endBeat).toBe(admittedOut);
                    const sourceOutFrame = Math.round(((admittedOut - 10) / 2) * hardware.sampleRate) - 1;
                    expect(hardware.buffer!.getChannelData(0)[sourceOutFrame]).toBe(sourceOutFrame);
                };
                const expectForeignEntryRetained = (id: string): void => {
                    expect(undoHistoryStore.value?.past.some((entry) => entry.id === id)).toBe(true);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).toBe('#123456');
                };
                const finalizeOpenEnding = async (): Promise<void> => {
                    const clipId = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips[0]!.id;
                    await tick(0.125);
                    await triggerLiveNoteOff(0, 64);
                    const firstWrap = playheadWrapCountRef.current;
                    await advanceUntil(
                        () =>
                            playheadWrapCountRef.current > firstWrap &&
                            captureEventPositionAt({ audioTime: hardware.now }).beat >= 8.25
                    );
                    await triggerLiveNoteOn(0, 67, 100);
                    expect(activeRecordingRef.midiAdmissions).toHaveLength(1);
                    let expectedEnd: number;
                    if (openEnding === 'reachable') {
                        const adoptedAt = hardware.now;
                        const adoptedBeat = captureEventPositionAt({ audioTime: hardware.now }).beat;
                        await executeAppAction(
                            { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } },
                            { skipUndo: true }
                        );
                        if (nativeCursor) {
                            hardware.nativeCursorBeat = (now) => adoptedBeat + (now - adoptedAt) * 2;
                        }
                        await tick();
                        await executeAppAction({ type: 'setPunchOut', payload: { beat: 15 } }, { skipUndo: true });
                        await advanceUntil(() => transportStore.value?.isRecording === false);
                        expectedEnd = 2 + (14 - 8);
                    } else {
                        await tick(0.125);
                        const stopPosition = captureEventPositionAt({ audioTime: hardware.now });
                        expectedEnd = 2 + (stopPosition.beat - 8);
                        await stopActiveRecording();
                    }
                    await recordingLifecycle.waitForCommits();
                    const clips = structuredClone(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips);
                    const notes = structuredClone(midiStore.value!.notesByClipId[clipId]!);
                    expect(notes.map((note) => [note.pitch, note.recordingPassIndex])).toEqual([
                        [64, 0],
                        [67, 1],
                    ]);
                    expect(notes[1]!.startBeat + notes[1]!.duration).toBeCloseTo(expectedEnd, 10);
                    if (openEnding === 'reachable') {
                        expectReachableClipEnd(clips[0]!.endBeat);
                    }
                    expect(undoHistoryStore.value!.past).toHaveLength(mixed ? 2 : 1);
                    await triggerLiveNoteOff(0, 67);
                    expect(midiStore.value!.notesByClipId[clipId]).toEqual(notes);
                    expectProjectProjection();
                    const audio = mixed ? structuredClone(recordedClips()) : null;
                    await undo();
                    if (mixed) {
                        expectNoRecordedClips();
                    }
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                    expect(midiStore.value!.notesByClipId[clipId] ?? []).toEqual([]);
                    await redo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(clips);
                    expect(midiStore.value!.notesByClipId[clipId]).toEqual(notes);
                    if (audio) {
                        expectRecordedClips(audio);
                    }
                };
                const runRemoveAbortSettlement = async (): Promise<void> => {
                    const result = await executeAppActionBatch(
                        [
                            { type: 'removeTrack', payload: { trackId: midiId } },
                            { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#123456' } },
                        ],
                        { shouldExecute: () => trackStore.value!.tracks.some((track) => track.id === midiId) }
                    );
                    expect(result.status).toBe('cancelled');
                    expect(getCrdtDoc<Project>('root')!.tracks.tracks.some((track) => track.id === midiId)).toBe(true);
                    await triggerLiveNoteOn(0, 65, 100);
                    expect(
                        activeRecordingRef.midiAdmissions.filter((admission) => admission.clipId === ownedMidiClipId)
                    ).toHaveLength(2);
                    await triggerLiveNoteOff(0, 65);
                };
                const captureRecoveredAudio = (): ReturnType<typeof recordedClips>[number] => {
                    const audio = structuredClone(recordedClips()[0]!);
                    expect(audio).toMatchObject({ startBeat: 0, muted: true, audioOffsetBeats: 0 });
                    const media = audioBufferCache.get(audio.audioBufferId!)!;
                    expect(media).toBe(hardware.buffer);
                    expect(media.getChannelData(0)[media.length - 1]).toBe(media.length - 1);
                    expect(notifyUser).toHaveBeenCalledWith(
                        'Audio kept as a muted recording. Align it before playback, then save your project.',
                        'warning'
                    );
                    return audio;
                };
                const expectNoRecoveredAudio = (): void => {
                    expect(recordedClips()).toEqual([]);
                    expect(hardware.buffer).toBeNull();
                };
                const runRecoverySettlement = async (): Promise<void> => {
                    const midiClips = structuredClone(
                        trackStore.value!.tracks.find((track) => track.id === midiId)!.clips
                    );
                    const notes = structuredClone(midiStore.value!.notesByClipId[ownedMidiClipId] ?? []);
                    expect(midiClips).toHaveLength(1);
                    expect(notes).toHaveLength(1);
                    expect(notes[0]!.startBeat + notes[0]!.duration).toBeCloseTo(expectedRecoveryMidiEnd, 10);
                    let audio: ReturnType<typeof recordedClips>[number] | null = null;
                    if (isRecoverySettlement) {
                        audio = captureRecoveredAudio();
                    } else {
                        expectNoRecoveredAudio();
                    }
                    expect(undoHistoryStore.value!.past).toHaveLength(isRecoverySettlement ? 2 : 1);
                    await undo();
                    expect(recordedClips()).toEqual([]);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                    expect(takeLaneStore.value!.lanes).toEqual([]);
                    await redo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(midiClips);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toEqual(notes);
                    if (audio) {
                        expectRecordedClips([audio]);
                    }
                    expectProjectProjection();
                };
                const expectAmbiguousSettlementKept = (): void => {
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toHaveLength(1);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toHaveLength(1);
                    expect(notifyUser).toHaveBeenCalledWith(
                        'Recording was kept, but its save or history could not be verified. Keep the project open and check it before continuing.',
                        'warning'
                    );
                    expect(
                        vi.mocked(notifyUser).mock.calls.filter(([message]) => message.startsWith('Recording was kept'))
                    ).toHaveLength(1);
                    registerCrdtStorageRuntime();
                    expectProjectProjection();
                };
                const expectReplacementSettlementKept = (): void => {
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toMatchObject([
                        { id: ownedMidiClipId, startBeat: 20, endBeat: 24, name: 'Replacement same ID' },
                    ]);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId] ?? []).toEqual([]);
                    expect(undoHistoryStore.value!.past).toHaveLength(3);
                    expectProjectProjection();
                };
                const expectEditedSettlementKept = (): void => {
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips[0]).toMatchObject({
                        id: ownedMidiClipId,
                        startBeat: 20,
                        endBeat: 21.03,
                    });
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toHaveLength(1);
                    expect(notifyUser).toHaveBeenCalledWith(
                        'Recording changed while it was finishing; your current edit was kept.',
                        'warning'
                    );
                };
                const expectRemovedSettlementKept = (): void => {
                    expect(trackStore.value!.tracks.some((track) => track.id === midiId)).toBe(false);
                    expect(midiStore.value!.notesByClipId[ownedMidiClipId]).toBeUndefined();
                };
                const runKeptSettlement = async (): Promise<void> => {
                    expect(recordedClips()).toHaveLength(1);
                    const audio = structuredClone(recordedClips()[0]!);
                    expect(audio.endBeat).toBe(admittedOut);
                    const frame = Math.round(((admittedOut - 10) / 2) * hardware.sampleRate) - 1;
                    expect(hardware.buffer!.getChannelData(0)[frame]).toBe(frame);
                    if (settlement === 'ambiguous') {
                        expectAmbiguousSettlementKept();
                        return;
                    }
                    if (settlement === 'replace' || settlement === 'replace-before') {
                        expectReplacementSettlementKept();
                        return;
                    }
                    if (settlement === 'edit') {
                        expectEditedSettlementKept();
                    } else {
                        expectRemovedSettlementKept();
                    }
                    const history = undoHistoryStore.value!.past;
                    expect(history).toHaveLength(2);
                    await undo();
                    expect(recordedClips()).toEqual([]);
                    await redo();
                    expect(recordedClips()).toEqual([audio]);
                    expectProjectProjection();
                };
                const expectForeignEntrySurvivesUndo = async (): Promise<void> => {
                    await undo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).not.toBe('#123456');
                    await redo();
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).toBe('#123456');
                };
                const expectReloadedHistoryKeepsForeignEntry = async (): Promise<void> => {
                    reloadSavedRecordingGeometryWithLiveHistory();
                    await undo();
                    expect(recordedClips()).toEqual([]);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                    expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.color).toBe('#123456');
                    await redo();
                    expect(recordedClips()).toEqual([audio]);
                    expect(midiStore.value?.notesByClipId[clip.id]).toEqual(committedNotes);
                    expect(takeLaneStore.value).toEqual(committedTakes);
                };
                if (nativeCursor) {
                    hardware.nativeCursorBeat = (now) => 10.25 + (now - 51) * 2;
                    if (openEnding) {
                        hardware.nativeCursorBeat = (now) => 8 + ((2.25 + (now - 51) * 2) % 4);
                    }
                    hardware.nativeTimingUnavailable = openEnding === 'native-pending';
                    setGestureClockSource({
                        getAudioTimeSeconds: () => hardware.now,
                        readNativeCursorBeats: () =>
                            hardware.nativeCursorBeat!(hardware.nativeAudibleNow ?? hardware.now),
                    });
                }
                if (initialReady) {
                    hardware.admissionGate = initialReady.promise;
                    transportStore.set({ ...transportStore.value!, isPlaying: false, playheadPosition: 10 });
                    playheadClockRef.beat = 10;
                    playheadClockRef.audioTimeSeconds = hardware.now;
                    playheadPositionRef.current = 10;
                    pendingPlayback = startPlayback();
                    await waitForRecordingStart();
                    expectPunchPending();
                    await triggerLiveNoteOn(0, 63, 100);
                    await triggerLiveNoteOff(0, 63);
                    expectNoMidiAdmissions();
                    initialReady.resolve();
                    await pendingPlayback;
                    expectMidiInputExcluded();
                    await tick(0.125);
                } else {
                    transportStore.set({ ...transportStore.value!, isPlaying: true });
                    startPlayheadScheduler();
                    await advanceUntil(() => transportStore.value?.isRecording === true);
                }
                if (nearOut) {
                    // Thirty milliseconds of lead-in needs a closer physical onset to
                    // discriminate the same 1/16-beat floor after compensation.
                    const inputBeat = latency > 0 ? 11.0299 : 11.02;
                    const current = captureEventPositionAt({ audioTime: hardware.now });
                    await tick((inputBeat - current.beat) / 2);
                    expectCaptureAtBeat(inputBeat);
                } else if (latency === 0) {
                    await tick(0.125);
                }
                if (openEnding === 'native-pending') {
                    await triggerLiveNoteOn(0, 63, 100);
                    await triggerLiveNoteOff(0, 63);
                    expectNoMidiAdmissions();
                    expectNoMidiNotesForActiveClip();
                    hardware.nativeTimingUnavailable = false;
                    await tick();
                }
                const onsetBeat = nativeCursor ? hardware.nativeCursorBeat!(hardware.now) : null;
                if (nativeCursor) {
                    // Input must retain its accepted native cursor even when the
                    // browser scheduling position deliberately names another beat.
                    playheadClockRef.beat = 8;
                    playheadClockRef.audioTimeSeconds = hardware.now;
                    if (!openEnding) {
                        expectNativeOnset(onsetBeat);
                    }
                }
                await triggerLiveNoteOn(0, 64, 100);
                expect(activeRecordingRef.midiAdmissions).toHaveLength(1);
                if (openEnding) {
                    await finalizeOpenEnding();
                    return;
                }
                if (nearOut === 'release') {
                    hardware.now += latency > 0 ? 0.000025 : 0.001;
                    await triggerLiveNoteOff(0, 64);
                }
                if (editOut) {
                    await executeAppAction({ type: 'setPunchOut', payload: { beat: 11.53 } }, { skipUndo: true });
                }
                if (latency > 0) {
                    const bound = schedulerSession.automaticPunch?.read();
                    if (bound?.status !== 'bounded') {
                        throw new Error('Missing latency punch ending');
                    }
                    hardware.now = bound.ending.contextSeconds + 0.01;
                    await triggerLiveNoteOn(0, 65, 100);
                    await triggerLiveNoteOff(0, 65);
                    await triggerLiveNoteOff(0, 64);
                }
                const ownedMidiClipId = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips[0]!.id;
                if (settlement === 'audio-failed') {
                    const terminal = hardware.terminal;
                    expectTerminalPresent(terminal);
                    hardware.terminal = null;
                    terminal!({ kind: 'failed', reason: 'worker-error' });
                }
                if (isRecoverySettlement) {
                    hardware.nativeWraps += 1;
                    hardware.nativeAdmissionSerial += 1;
                    if (settlement === 'recovery-unsounded' || settlement === 'recovery-unsounded-stop') {
                        const bound = schedulerSession.automaticPunch?.read();
                        if (bound?.status !== 'bounded') {
                            throw new Error('Missing native MIDI target');
                        }
                        hardware.nativeAudibleNow = bound.ending.contextSeconds - 0.1;
                        if (settlement === 'recovery-unsounded-stop') {
                            hardware.now = bound.ending.contextSeconds + TICK_SECONDS;
                            const accepted = captureEventPositionAt({ audioTime: hardware.now });
                            expectRecoveredBeatBeforePunchOut(accepted.beat, admittedOut);
                            expectedRecoveryMidiEnd = accepted.beat - 10;
                            await stopActiveRecording();
                        } else {
                            await tick(bound.ending.contextSeconds - hardware.now + TICK_SECONDS);
                        }
                        expectRecoveryInsideLoop(bound.ending.contextSeconds, admittedOut);
                        if (settlement !== 'recovery-unsounded-stop') {
                            expectRecoveryStillOpen();
                            hardware.nativeAudibleNow = hardware.now;
                        }
                    }
                }
                if (settlement === 'remove-abort') {
                    await runRemoveAbortSettlement();
                }
                if (settlement === 'replace-before') {
                    flushAutomergeStorageWrites();
                    await executeAppAction({ type: 'removeClip', payload: { clipId: ownedMidiClipId } });
                    await executeAppAction({
                        type: 'addClip',
                        payload: {
                            id: ownedMidiClipId,
                            trackId: midiId,
                            startBeat: 20,
                            endBeat: 24,
                            name: 'Replacement same ID',
                            type: 'midi',
                        },
                    });
                    await triggerLiveNoteOn(0, 65, 100);
                    await triggerLiveNoteOff(0, 65);
                    await triggerLiveNoteOff(0, 64);
                    expectNoNotesForClip(ownedMidiClipId);
                }
                if (settlement === 'all-remove') {
                    await executeAppAction({ type: 'removeTrack', payload: { trackId: midiId } });
                    if (mixed) {
                        await executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_ID } });
                    }
                    await stopActiveRecording();
                    expectAllRemoveSettlement();
                    return;
                }
                if (settlement === 'remove-before') {
                    await executeAppAction({ type: 'removeTrack', payload: { trackId: midiId } });
                }
                if (terminalGate) {
                    const bound = schedulerSession.automaticPunch?.read();
                    if (bound?.status !== 'bounded') {
                        throw new Error('Missing mixed punch ending');
                    }
                    hardware.flushGate = terminalGate.promise;
                    const closingTick = tick(bound.ending.contextSeconds - hardware.now + TICK_SECONDS);
                    await waitForFirstFlush();
                    if (settlement === 'root-aba') {
                        flushAutomergeStorageWrites();
                        replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
                        replaceCrdtDoc({ id: 'root', doc: cloneAutomergeDoc(getCrdtDoc('root')!) });
                        successorDocument = JSON.stringify(getCrdtDoc('root'));
                    } else if (settlement === 'ambiguous') {
                        let failNextPublication = true;
                        configureAutomergeStoragePort({
                            getDoc: (docId) => getCrdtDoc<Record<string, unknown>>(docId),
                            getDocHeads: (docId) => getHeads(getCrdtDoc<Record<string, unknown>>(docId)!),
                            hasDoc: (docId) => !!getCrdtDoc(docId),
                            getSemanticMessage: () => undefined,
                            mutateDoc: ({
                                docId,
                                changedKeys,
                                changeFn,
                                beforeChange,
                                message,
                                snapshotTransaction,
                            }) => {
                                mutateCrdtDoc({
                                    id: docId,
                                    changeFn,
                                    beforeChange,
                                    message,
                                    snapshotTransaction,
                                    localSlots: changedKeys,
                                });
                                if (failNextPublication) {
                                    failNextPublication = false;
                                    throw new Error(
                                        'controlled observer failure after actual mixed recording publication'
                                    );
                                }
                            },
                        });
                    } else if (settlement === 'replace') {
                        await executeAppAction({ type: 'removeClip', payload: { clipId: ownedMidiClipId } });
                        await executeAppAction({
                            type: 'addClip',
                            payload: {
                                id: ownedMidiClipId,
                                trackId: midiId,
                                startBeat: 20,
                                endBeat: 24,
                                name: 'Replacement same ID',
                                type: 'midi',
                            },
                        });
                    } else if (settlement === 'remove-after') {
                        await executeAppAction({ type: 'removeTrack', payload: { trackId: midiId } });
                    } else if (settlement === 'edit') {
                        await executeAppAction({
                            type: 'moveClip',
                            payload: { clipId: ownedMidiClipId, trackId: midiId, startBeat: 20 },
                        });
                    } else if (!settlement) {
                        await executeAppAction({
                            type: 'setTrackColor',
                            payload: { trackId: midiId, color: '#123456' },
                        });
                        foreignEntryId = undoHistoryStore.value?.past.at(-1)?.id;
                    }
                    terminalGate.resolve();
                    await closingTick;
                }
                await advanceUntil(() => transportStore.value?.isRecording === false);
                await recordingLifecycle.waitForCommits();
                flushAutomergeStorageWrites();
                if (settlement === 'audio-failed' || settlement === 'unstarted' || isRecoverySettlement) {
                    await runRecoverySettlement();
                    return;
                }
                if (settlement === 'root-aba') {
                    expectRootAbaRolledBack();
                    return;
                }
                if (settlement === 'remove-abort') {
                    // The aborted removal owns no history and the original gesture still publishes.
                    expectRemoveAbortKept();
                }
                if (settlement && settlement !== 'remove-abort') {
                    await runKeptSettlement();
                    return;
                }
                const clips = trackStore.value!.tracks.find((track) => track.id === midiId)!.clips;
                expect(clips).toHaveLength(1);
                const clip = clips[0]!;
                const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
                expect(notes).toHaveLength(settlement === 'remove-abort' ? 2 : 1);
                const note = notes.find((candidate) => candidate.pitch === 64)!;
                if (onsetBeat !== null) {
                    expectMidiNoteOnset(note.startBeat, onsetBeat, clip.startBeat);
                }
                if (latency > 0) {
                    expectMidiLatencyOffset(clip.midiOffsetBeats, latency);
                    if (!nearOut) {
                        expectMidiNoteStartsAtZero(note.startBeat);
                    }
                }
                const sourceOut = admittedOut - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                expect(note.startBeat + note.duration).toBeCloseTo(sourceOut, 10);
                if (nearOut) {
                    expectNearOutNote();
                }
                expect(clip.endBeat).toBe(admittedOut);
                const takes = takeLaneStore.value!.lanes.find((row) => row.trackId === midiId)!.takes;
                expect(takes).toHaveLength(1);
                expect(takes[0]).toMatchObject({
                    clipId: clip.id,
                    endBeat: admittedOut,
                    recordingPassIndex: note.recordingPassIndex,
                });
                if (!mixed) {
                    expectSingleUndoEntry();
                }
                const audio = mixed ? structuredClone(recordedClips()[0]) : null;
                if (audio) {
                    expectAudioOutCaptured(audio);
                }
                expectProjectProjection();
                const committedNotes = structuredClone(notes);
                const committedClips = structuredClone(clips);
                const committedTakes = structuredClone(takeLaneStore.value);
                await triggerLiveNoteOff(0, 64);
                expect(midiStore.value?.notesByClipId[clip.id]).toEqual(committedNotes);
                await undo();
                if (foreignEntryId) {
                    expectForeignEntryRetained(foreignEntryId);
                }
                expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual([]);
                if (mixed) {
                    expectNoRecordedClips();
                }
                expect(midiStore.value?.notesByClipId[clip.id] ?? []).toEqual([]);
                expect(takeLaneStore.value!.lanes).toEqual([]);
                if (foreignEntryId) {
                    await expectForeignEntrySurvivesUndo();
                }
                await redo();
                expect(trackStore.value!.tracks.find((track) => track.id === midiId)!.clips).toEqual(committedClips);
                expect(midiStore.value?.notesByClipId[clip.id]).toEqual(committedNotes);
                expect(takeLaneStore.value).toEqual(committedTakes);
                if (audio) {
                    expectRecordedClips([audio]);
                }
                expectProjectProjection();
                if (foreignEntryId) {
                    await expectReloadedHistoryKeepsForeignEntry();
                }
            } finally {
                initialReady?.resolve();
                await pendingPlayback;
                terminalGate?.resolve();
                await triggerLiveNoteOff(0, 64);
                setMidiInputTrack(null);
                for (const key of Object.keys(audioEngine.context)) {
                    if (!Object.hasOwn(contextDescriptors, key)) {
                        Reflect.deleteProperty(audioEngine.context, key);
                    }
                }
                Object.defineProperties(audioEngine.context, contextDescriptors);
            }
        }
    );
});
