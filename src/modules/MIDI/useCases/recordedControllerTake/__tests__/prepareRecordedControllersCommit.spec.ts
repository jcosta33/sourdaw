import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { activeRecordingRef, takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, startRecording } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { transportStore } from '#/modules/Transport/stores';
import { createHandler } from '#/utils/createHandler';

import { recordedControllerTakeState as state } from '../../../repositories/webMidi/recordedControllerTakeState';
import { midiLearnRouting } from '../../webMidiInput/midiLearnRouting';
import { beginRecordedControllerTake } from '../beginRecordedControllerTake';
import { bufferRecordedMidiCC } from '../bufferRecordedMidiCC';
import { bufferRecordedMidiNote } from '../bufferRecordedMidiNote';
import { bufferRecordedMidiPitchBend } from '../bufferRecordedMidiPitchBend';
import { captureRecordedControllerRetirement } from '../captureRecordedControllerRetirement';
import { openRecordedControllerBuffer } from '../openRecordedControllerBuffer';
import { planRecordedControllers } from '../planRecordedControllers';
import { prepareRecordedControllersCommit } from '../prepareRecordedControllersCommit';

const clip = { id: 'owned-controller-clip', startBeat: 4, endBeat: 8 };
function append(value: number): void {
    bufferRecordedMidiCC({ clipId: clip.id, row: { controller: 1, value, beat: 1, channel: 0 } });
}
const noMidiLearnRouting = {
    getMidiLearnState: () => null,
    completeMidiLearn: () => undefined,
    applyMidiMappings: () => undefined,
};

describe('prepared recorded controller ownership', () => {
    beforeEach(() => {
        resetCrdtProjectAuthority('prepared controller owner');
        transportStore.set({ ...transportStore.value!, isRecording: true });
        state.buffers.clear();
        state.openedClipIds.clear();
        state.committedClipIds.clear();
        state.carriedOverClips.clear();
        state.preparedCommitClipIds.clear();
        state.heldPedalSeeds.clear();
        state.bendRangeSeeds.clear();
        state.heldWheelSeeds.clear();
        state.openedClipIds.add(clip.id);
        openRecordedControllerBuffer(clip.id);
    });

    afterEach(() => {
        transportStore.set({ ...transportStore.value!, isRecording: false });
    });

    it('plans stable row IDs without consuming the owner before publication, then finishes once', async () => {
        append(10);
        const buffer = state.buffers.get(clip.id)!;
        const prepared = prepareRecordedControllersCommit({ clip });
        expect(prepared.rows.cc).toEqual(buffer.cc);
        expect(state.buffers.get(clip.id)).toBe(buffer);
        expect(buffer.cc).toHaveLength(1);
        expect(state.openedClipIds.has(clip.id)).toBe(true);
        await prepared.finish();
        expect(state.buffers.has(clip.id)).toBe(false);
        expect(state.committedClipIds.has(clip.id)).toBe(true);
        // A stale repeated finish cannot consume a replacement owner.
        state.committedClipIds.delete(clip.id);
        append(20);
        const replacement = state.buffers.get(clip.id);
        await prepared.finish();
        expect(state.buffers.get(clip.id)).toBe(replacement);
        expect(replacement?.cc[0]?.value).toBe(20);
    });

    it('plans every row present at describe and keeps only later suffix rows and replacement seeds', async () => {
        append(10);
        state.carriedOverClips.set(clip.id, { cc: 1, pitchBend: 0 });
        append(20);
        const prepared = prepareRecordedControllersCommit({ clip });
        expect(prepared.rows.cc.map((row) => row.value)).toEqual([10, 20]);
        append(30);
        const replacementSeeds = [{ id: 'successor-seed', controller: 64, value: 127, beat: 0, channel: 0 }];
        state.heldPedalSeeds.set(clip.id, replacementSeeds);
        await prepared.finish();
        expect(state.buffers.get(clip.id)?.cc.map((row) => row.value)).toEqual([30]);
        expect(state.heldPedalSeeds.get(clip.id)).toBe(replacementSeeds);
        expect(state.openedClipIds.has(clip.id)).toBe(false);
        expect(state.committedClipIds.has(clip.id)).toBe(false);
    });

    it.each(['buffer', 'root'] as const)('cannot finish a replacement %s owner', async (replacement) => {
        append(10);
        const prepared = prepareRecordedControllersCommit({ clip });
        if (replacement === 'root') {
            resetCrdtProjectAuthority('replacement controller root');
        } else {
            state.buffers.delete(clip.id);
            append(20);
        }
        const retained = state.buffers.get(clip.id);
        await prepared.finish();
        expect(state.buffers.get(clip.id)).toBe(retained);
        expect(retained?.cc).toHaveLength(1);
        expect(state.openedClipIds.has(clip.id)).toBe(true);
    });

    it('does not consume a replacement carried owner or its membership', async () => {
        append(10);
        state.carriedOverClips.set(clip.id, { cc: 1, pitchBend: 0 });
        const prepared = prepareRecordedControllersCommit({ clip });
        const replacement = { cc: 1, pitchBend: 0 };
        state.carriedOverClips.set(clip.id, replacement);
        append(20);
        await prepared.finish();
        expect(state.carriedOverClips.get(clip.id)).toBe(replacement);
        expect(state.openedClipIds.has(clip.id)).toBe(true);
        expect(state.buffers.get(clip.id)?.cc.map((row) => row.value)).toEqual([10, 20]);
    });

    it('retires only its old prefix when a successor take reuses the captured buffer', () => {
        const retire = captureRecordedControllerRetirement(clip.id);
        append(10);
        state.carriedOverClips.set(clip.id, { cc: 1, pitchBend: 0 });
        append(20);
        retire();
        expect(state.buffers.get(clip.id)?.cc.map((row) => row.value)).toEqual([20]);
        expect(state.openedClipIds.has(clip.id)).toBe(false);
        expect(state.carriedOverClips.has(clip.id)).toBe(false);
        retire();
        expect(state.buffers.get(clip.id)?.cc.map((row) => row.value)).toEqual([20]);
    });

    it('retires remaining membership after the falling edge already dropped its missing buffer', () => {
        const retire = captureRecordedControllerRetirement(clip.id);
        state.buffers.delete(clip.id);
        expect(state.openedClipIds.has(clip.id)).toBe(true);
        retire();
        expect(state.openedClipIds.has(clip.id)).toBe(false);
        expect(state.committedClipIds.has(clip.id)).toBe(false);
    });

    it('cannot retire a replacement buffer or root', () => {
        const retire = captureRecordedControllerRetirement(clip.id);
        state.buffers.delete(clip.id);
        append(20);
        const replacement = state.buffers.get(clip.id);
        retire();
        expect(state.buffers.get(clip.id)).toBe(replacement);
        const retireBeforeRootChange = captureRecordedControllerRetirement(clip.id);
        resetCrdtProjectAuthority('retirement replacement root');
        retireBeforeRootChange();
        expect(state.buffers.get(clip.id)).toBe(replacement);
    });

    it('treats suffix notes arriving after prepare as hasSuffix when a CC buffer already existed at prepare', async () => {
        append(10);
        const prepared = prepareRecordedControllersCommit({ clip });
        expect(state.preparedCommitClipIds.has(clip.id)).toBe(true);

        bufferRecordedMidiNote({
            clipId: clip.id,
            note: { id: 'suffix-note-with-cc', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 },
        });
        await prepared.finish();

        expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);
        expect(state.openedClipIds.has(clip.id)).toBe(false);
        expect(state.committedClipIds.has(clip.id)).toBe(false);
        expect(state.buffers.get(clip.id)?.cc).toEqual([]);
        expect(state.buffers.get(clip.id)?.notes.map((n) => n.id)).toEqual(['suffix-note-with-cc']);
    });

    it('treats suffix notes arriving after prepare as hasSuffix even when buffer was undefined at prepare', async () => {
        state.buffers.delete(clip.id);
        const prepared = prepareRecordedControllersCommit({ clip });
        expect(state.preparedCommitClipIds.has(clip.id)).toBe(true);
        expect(state.buffers.has(clip.id)).toBe(false);

        bufferRecordedMidiNote({
            clipId: clip.id,
            note: { id: 'suffix-note-only', pitch: 64, startBeat: 1.5, duration: 0.5, velocity: 100 },
        });
        await prepared.finish();

        expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);
        expect(state.openedClipIds.has(clip.id)).toBe(false);
        expect(state.committedClipIds.has(clip.id)).toBe(false);
        expect(state.buffers.get(clip.id)?.notes.map((n) => n.id)).toEqual(['suffix-note-only']);
    });

    it.each(['root', 'buffer', 'committedClipIds', 'carriedOverClips', 'missing-prefix'] as const)(
        'clears its preparedCommitClipIds token on early return (%s) without clobbering a newer commit',
        async (reason) => {
            append(10);
            const first = prepareRecordedControllersCommit({ clip });
            const firstToken = state.preparedCommitClipIds.get(clip.id);
            expect(firstToken).toBeTypeOf('symbol');

            if (reason === 'root') {
                resetCrdtProjectAuthority('replacement controller root');
            } else if (reason === 'buffer') {
                state.buffers.delete(clip.id);
                append(20);
            } else if (reason === 'committedClipIds') {
                state.committedClipIds.add(clip.id);
            } else if (reason === 'carriedOverClips') {
                state.carriedOverClips.set(clip.id, { cc: 1, pitchBend: 0 });
            } else {
                state.buffers.get(clip.id)?.cc.splice(0, 1);
            }

            await first.finish();
            expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);

            // A newer prepared commit token must survive a stale earlier finish() or release().
            state.committedClipIds.delete(clip.id);
            state.carriedOverClips.delete(clip.id);
            state.buffers.delete(clip.id);
            append(30);
            const stale = prepareRecordedControllersCommit({ clip });
            state.buffers.delete(clip.id);
            append(40);
            const newer = prepareRecordedControllersCommit({ clip });
            const newerToken = state.preparedCommitClipIds.get(clip.id);
            expect(newerToken).toBeTypeOf('symbol');

            await stale.finish();
            expect(state.preparedCommitClipIds.get(clip.id)).toBe(newerToken);
            stale.release();
            expect(state.preparedCommitClipIds.get(clip.id)).toBe(newerToken);

            await newer.finish();
            expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);
        }
    );

    it.each(['cc', 'bend'] as const)(
        'keeps a suffix buffer and its opened membership when a stale finish sees a replaced %s prefix',
        async (lane) => {
            const appendLane = (value: number): void => {
                if (lane === 'cc') {
                    append(value);
                    return;
                }
                bufferRecordedMidiPitchBend({ clipId: clip.id, row: { value, beat: value, channel: 0 } });
            };
            appendLane(10);
            const stale = prepareRecordedControllersCommit({ clip });
            const buffer = state.buffers.get(clip.id)!;
            if (lane === 'cc') {
                buffer.cc.splice(0, 1);
            } else {
                buffer.pitchBend.splice(0, 1);
            }
            appendLane(20);
            const newer = prepareRecordedControllersCommit({ clip });
            const newerToken = state.preparedCommitClipIds.get(clip.id);
            expect(newerToken).toBeTypeOf('symbol');

            await stale.finish();

            expect(state.buffers.get(clip.id)).toBe(buffer);
            if (lane === 'cc') {
                expect(buffer.cc.map((row) => row.value)).toEqual([20]);
            } else {
                expect(buffer.pitchBend.map((row) => row.value)).toEqual([20]);
            }
            expect(state.openedClipIds.has(clip.id)).toBe(true);
            expect(state.committedClipIds.has(clip.id)).toBe(false);
            expect(state.preparedCommitClipIds.get(clip.id)).toBe(newerToken);

            await newer.finish();
            expect(state.buffers.has(clip.id)).toBe(false);
            expect(state.committedClipIds.has(clip.id)).toBe(true);
            expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);
        }
    );

    it('clears a prepared commit token when its take is retired', () => {
        append(10);
        prepareRecordedControllersCommit({ clip });
        expect(state.preparedCommitClipIds.has(clip.id)).toBe(true);

        captureRecordedControllerRetirement(clip.id)();

        expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);
        expect(state.buffers.has(clip.id)).toBe(false);
        expect(state.openedClipIds.has(clip.id)).toBe(false);
    });

    it('clears a prepared commit token when the next take begins for a clip no longer awaiting commit', () => {
        midiLearnRouting.configure(noMidiLearnRouting);
        append(10);
        prepareRecordedControllersCommit({ clip });
        expect(state.preparedCommitClipIds.has(clip.id)).toBe(true);

        beginRecordedControllerTake();

        expect(state.preparedCommitClipIds.has(clip.id)).toBe(false);
    });
});

describe('commitRecording preparedCommitClipIds cleanup on refusal or abort', () => {
    const TRACK_ID = 'track-midi-abort-cleanup';
    const noActionHistoryMetadataPort = {
        record: () => [],
        markReverted: () => ({ status: 'unavailable' as const }),
        clear: () => undefined,
    };

    function createMidiTrack(): Track {
        return {
            id: TRACK_ID,
            name: 'MIDI',
            kind: 'midi',
            muted: false,
            soloed: false,
            armed: true,
            gain: 0.8,
            pan: 0,
            color: '#ff0000',
            clips: [],
            devices: [],
            sends: [],
            frozen: false,
            freezeState: { status: 'unfrozen' },
            parentId: null,
            collapsed: false,
            inputMonitoring: 'auto',
            hidden: false,
            disabled: false,
            height: 80,
            outputId: 'master',
            automationMode: 'read',
            groupId: null,
            soloSafe: false,
            notes: '',
            inputId: null,
            activeAlternativeId: 'alt-1',
            alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
            vcaGroupId: null,
            midiOutputTrackId: null,
            followChordTrack: false,
            midiFx: [],
        };
    }

    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('commitRecording prepared cleanup');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({ tracks: [createMidiTrack()], selectedTrackId: TRACK_ID, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        transportStore.set({ ...transportStore.value!, isRecording: true, playheadPosition: 4 });
        state.buffers.clear();
        state.openedClipIds.clear();
        state.committedClipIds.clear();
        state.carriedOverClips.clear();
        state.preparedCommitClipIds.clear();
        state.heldPedalSeeds.clear();
        state.bendRangeSeeds.clear();
        state.heldWheelSeeds.clear();
    });

    afterEach(() => {
        transportStore.set({ ...transportStore.value!, isRecording: false });
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('releases preparedCommitClipIds when executeAppAction aborts via shouldCommit returning false', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        state.openedClipIds.add(provisional.id);
        bufferRecordedMidiCC({ clipId: provisional.id, row: { controller: 1, value: 64, beat: 1, channel: 0 } });
        flushAutomergeStorageWrites();
        const buffer = state.buffers.get(provisional.id);
        const action = { type: 'commitRecording' as const, payload: { clip: { ...provisional, endBeat: 8 } } };
        const planned = planRecordedControllers({ clip: action.payload.clip });

        await executeAppAction(action, { shouldCommit: () => false });
        flushAutomergeStorageWrites();

        expect(state.preparedCommitClipIds.has(provisional.id)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[provisional.id]).toBeUndefined();
        expect(state.buffers.get(provisional.id)).toBe(buffer);
        expect(buffer?.cc.map((row) => row.value)).toEqual([64]);
        expect(state.openedClipIds.has(provisional.id)).toBe(true);
        expect(state.committedClipIds.has(provisional.id)).toBe(false);
        expect(planRecordedControllers({ clip: action.payload.clip })).toEqual(planned);
    });

    it('releases preparedCommitClipIds when owning track disappears between describe and execute', async () => {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        state.openedClipIds.add(provisional.id);
        bufferRecordedMidiCC({ clipId: provisional.id, row: { controller: 1, value: 64, beat: 1, channel: 0 } });

        const handler = getArrangementHandlers().commitRecording;
        const action = { type: 'commitRecording' as const, payload: { clip: { ...provisional, endBeat: 8 } } };
        const buffer = state.buffers.get(provisional.id);
        const planned = planRecordedControllers({ clip: action.payload.clip });
        handler.describe(action);
        expect(state.preparedCommitClipIds.has(provisional.id)).toBe(true);

        trackStore.set({ ...trackStore.value!, tracks: [] });
        const result = await handler.execute(action);

        expect(result).toEqual({ status: 'conflict', reason: `Track "${TRACK_ID}" does not exist` });
        expect(state.preparedCommitClipIds.has(provisional.id)).toBe(false);
        expect(state.buffers.get(provisional.id)).toBe(buffer);
        expect(buffer?.cc.map((row) => row.value)).toEqual([64]);
        expect(state.openedClipIds.has(provisional.id)).toBe(true);
        expect(state.committedClipIds.has(provisional.id)).toBe(false);
        expect(planRecordedControllers({ clip: action.payload.clip })).toEqual(planned);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[provisional.id]).toBeUndefined();
    });

    function commitAction(provisional: NonNullable<ReturnType<typeof startRecording>[number]>) {
        return { type: 'commitRecording' as const, payload: { clip: { ...provisional, endBeat: 8 } } };
    }

    function recordMidiTake(): { clipId: string; action: ReturnType<typeof commitAction> } {
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        state.openedClipIds.add(provisional.id);
        bufferRecordedMidiCC({ clipId: provisional.id, row: { controller: 1, value: 64, beat: 1, channel: 0 } });
        flushAutomergeStorageWrites();
        return { clipId: provisional.id, action: commitAction(provisional) };
    }

    it('releases preparedCommitClipIds when a batch refuses the MIDI commit on its missing owning track', async () => {
        const { clipId, action } = recordMidiTake();
        const buffer = state.buffers.get(clipId);
        trackStore.set({ ...trackStore.value!, tracks: [] });

        const result = await executeAppActionBatch([action]);

        expect(result.status).toBe('conflicted');
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(state.buffers.get(clipId)).toBe(buffer);
        expect(buffer?.cc.map((row) => row.value)).toEqual([64]);
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.committedClipIds.has(clipId)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
    });

    it('releases preparedCommitClipIds when authorizeFirstHandler refuses the batch', async () => {
        const { clipId, action } = recordMidiTake();
        const buffer = state.buffers.get(clipId);

        const result = await executeAppActionBatch([action], {
            authorizeFirstHandler: () => 'recording changed',
        });

        expect(result).toEqual({ status: 'rejected', reason: 'recording changed', actions: [] });
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(state.buffers.get(clipId)).toBe(buffer);
        expect(buffer?.cc.map((row) => row.value)).toEqual([64]);
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.committedClipIds.has(clipId)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
    });

    it('releases preparedCommitClipIds when execution authority is revoked before the first handler', async () => {
        const { clipId, action } = recordMidiTake();
        const buffer = state.buffers.get(clipId);
        let calls = 0;

        const result = await executeAppActionBatch([action], {
            shouldExecute: () => ++calls === 1,
        });

        expect(result).toEqual({
            status: 'cancelled',
            reason: 'Batch execution authority was revoked',
            actions: [],
        });
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(state.buffers.get(clipId)).toBe(buffer);
        expect(buffer?.cc.map((row) => row.value)).toEqual([64]);
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.committedClipIds.has(clipId)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
    });

    it('releases preparedCommitClipIds when a sibling refuses preparation after the MIDI commit is described', async () => {
        const { clipId, action } = recordMidiTake();
        const buffer = state.buffers.get(clipId);
        registerHandlerMap({
            setEditingTool: createHandler<'setEditingTool'>({
                undoable: true,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                execute: () => undefined,
            }),
        });

        const result = await executeAppActionBatch([action, { type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            requireCompensation: true,
        });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action is not compensable inside an atomic batch: setEditingTool',
            actions: [],
        });
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(state.buffers.get(clipId)).toBe(buffer);
        expect(buffer?.cc.map((row) => row.value)).toEqual([64]);
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.committedClipIds.has(clipId)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
    });

    it('reuses the describe snapshot at execute and leaves a row arriving in that window buffered', async () => {
        const { clipId, action } = recordMidiTake();
        const handlers = getArrangementHandlers();
        const original = handlers.commitRecording;
        if (original.previewExecution !== 'unsupported-external') {
            throw new Error('Cache fixture requires the recording handler’s external contract');
        }
        let describedCcSnapshot: unknown = null;
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            commitRecording: {
                ...original,
                describe: (recordingAction, context) => {
                    const described = original.describe(recordingAction, context);
                    if (described.redoAction?.type === 'restoreRecording') {
                        describedCcSnapshot = described.redoAction.payload.midiCcSnapshot;
                    }
                    bufferRecordedMidiCC({ clipId, row: { controller: 1, value: 99, beat: 2, channel: 0 } });
                    bufferRecordedMidiPitchBend({ clipId, row: { value: 321, beat: 2, channel: 0 } });
                    return described;
                },
            },
        });

        await executeAppAction(action);
        flushAutomergeStorageWrites();

        expect(midiStore.value?.ccByClipId[clipId]).toEqual(describedCcSnapshot);
        expect(midiStore.value?.pitchBendByClipId[clipId]).toBeUndefined();
        expect(state.buffers.get(clipId)?.cc.map((row) => row.value)).toEqual([99]);
        expect(state.buffers.get(clipId)?.pitchBend.map((row) => row.value)).toEqual([321]);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
    });

    it('keeps a newer prepared token when an older abort cleanup runs again', async () => {
        const { clipId, action } = recordMidiTake();
        const handler = getArrangementHandlers().commitRecording;
        handler.describe(action);
        const firstToken = state.preparedCommitClipIds.get(clipId);
        const olderAbort = handler.prepareAbort?.(action);
        if (!olderAbort) {
            throw new Error('expected a prepared abort cleanup');
        }
        await olderAbort();
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);

        handler.describe(action);
        const newerToken = state.preparedCommitClipIds.get(clipId);
        expect(newerToken).toBeTypeOf('symbol');
        expect(newerToken).not.toBe(firstToken);

        await olderAbort();
        expect(state.preparedCommitClipIds.get(clipId)).toBe(newerToken);
    });

    it('rebuilds a fresh prepared commit for the same action after an abort, buffering a note in the retry window', async () => {
        const { clipId, action } = recordMidiTake();
        await executeAppAction(action, { shouldCommit: () => false });
        flushAutomergeStorageWrites();

        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.buffers.get(clipId)?.cc.map((row) => row.value)).toEqual([64]);

        bufferRecordedMidiCC({ clipId, row: { controller: 1, value: 65, beat: 1.5, channel: 0 } });
        const handlers = getArrangementHandlers();
        const original = handlers.commitRecording;
        if (original.previewExecution !== 'unsupported-external') {
            throw new Error('Retry fixture requires the recording handler’s external contract');
        }
        let tokenPresentDuringExecute = false;
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            commitRecording: {
                ...original,
                execute: (recordingAction, context) => {
                    tokenPresentDuringExecute = state.preparedCommitClipIds.has(clipId);
                    bufferRecordedMidiNote({
                        clipId,
                        note: {
                            id: 'retry-window-note',
                            pitch: 60,
                            startBeat: 1,
                            duration: 0.5,
                            velocity: 100,
                        },
                    });
                    return original.execute(recordingAction, context);
                },
            },
        });

        await executeAppAction(action);
        flushAutomergeStorageWrites();

        expect(tokenPresentDuringExecute).toBe(true);
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
        expect(midiStore.value?.ccByClipId[clipId]?.map((row) => row.value)).toEqual([64, 65]);
        expect(midiStore.value?.notesByClipId[clipId]).toBeUndefined();
        expect(state.buffers.get(clipId)?.cc).toEqual([]);
        expect(state.buffers.get(clipId)?.notes.map((note) => note.id)).toEqual(['retry-window-note']);
        expect(state.openedClipIds.has(clipId)).toBe(false);
        expect(state.committedClipIds.has(clipId)).toBe(false);
    });

    it('keeps a prepared token until every live description lease releases it', () => {
        const { clipId, action } = recordMidiTake();
        const handler = getArrangementHandlers().commitRecording;
        const lease = (): (() => void) => {
            const release = handler.leaseDescription?.(action);
            if (!release) {
                throw new Error('expected the recording handler to lease its description');
            }
            return release;
        };

        const releaseA = lease();
        handler.describe(action);
        const firstToken = state.preparedCommitClipIds.get(clipId);
        expect(firstToken).toBeTypeOf('symbol');

        const releaseB = lease();
        handler.describe(action);
        expect(state.preparedCommitClipIds.get(clipId)).toBe(firstToken);

        releaseB();
        expect(state.preparedCommitClipIds.get(clipId)).toBe(firstToken);

        const releaseC = lease();
        handler.describe(action);
        expect(state.preparedCommitClipIds.get(clipId)).toBe(firstToken);

        releaseA();
        expect(state.preparedCommitClipIds.get(clipId)).toBe(firstToken);

        releaseC();
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);

        const releaseNew = lease();
        handler.describe(action);
        const secondToken = state.preparedCommitClipIds.get(clipId);
        expect(secondToken).toBeTypeOf('symbol');
        expect(secondToken).not.toBe(firstToken);

        releaseNew();
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
    });

    it('plans a fresh commit for a batch retry after eviction, including a row buffered in between', async () => {
        const { clipId, action } = recordMidiTake();
        registerHandlerMap({
            setEditingTool: createHandler<'setEditingTool'>({
                undoable: true,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                execute: () => undefined,
            }),
        });

        const refused = await executeAppActionBatch(
            [action, { type: 'setEditingTool', payload: { tool: 'marquee' } }],
            { requireCompensation: true }
        );
        expect(refused).toEqual({
            status: 'rejected',
            reason: 'Action is not compensable inside an atomic batch: setEditingTool',
            actions: [],
        });
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);

        bufferRecordedMidiCC({ clipId, row: { controller: 1, value: 65, beat: 1.5, channel: 0 } });

        const handlers = getArrangementHandlers();
        const original = handlers.commitRecording;
        if (original.previewExecution !== 'unsupported-external') {
            throw new Error('Retry fixture requires the recording handler’s external contract');
        }
        let describedCcSnapshot: unknown = null;
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            commitRecording: {
                ...original,
                describe: (recordingAction, context) => {
                    const described = original.describe(recordingAction, context);
                    if (described.redoAction?.type === 'restoreRecording') {
                        describedCcSnapshot = described.redoAction.payload.midiCcSnapshot;
                    }
                    return described;
                },
            },
        });

        const retried = await executeAppActionBatch([action]);
        flushAutomergeStorageWrites();

        expect(retried.status).toBe('committed');
        expect(midiStore.value?.ccByClipId[clipId]?.map((row) => row.value)).toEqual([64, 65]);
        expect(describedCcSnapshot).toEqual(midiStore.value?.ccByClipId[clipId]);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
        expect(state.buffers.has(clipId)).toBe(false);
        expect(state.committedClipIds.has(clipId)).toBe(true);
    });

    it('keeps a prepared token when the next take begins while the opened clip still awaits its commit', () => {
        midiLearnRouting.configure(noMidiLearnRouting);
        const { clipId, action } = recordMidiTake();
        const handler = getArrangementHandlers().commitRecording;
        const release = handler.leaseDescription?.(action);
        if (!release) {
            throw new Error('expected the recording handler to lease its description');
        }
        handler.describe(action);
        const token = state.preparedCommitClipIds.get(clipId);
        expect(token).toBeTypeOf('symbol');
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.committedClipIds.has(clipId)).toBe(false);
        expect(activeRecordingRef.current).toContain(clipId);
        expect(trackStore.value?.tracks.some((track) => track.clips.some((clip) => clip.id === clipId))).toBe(true);

        beginRecordedControllerTake();

        expect(state.preparedCommitClipIds.get(clipId)).toBe(token);
        expect(state.openedClipIds.has(clipId)).toBe(true);
        expect(state.carriedOverClips.has(clipId)).toBe(true);
        release();
        expect(state.preparedCommitClipIds.has(clipId)).toBe(false);
    });
});
