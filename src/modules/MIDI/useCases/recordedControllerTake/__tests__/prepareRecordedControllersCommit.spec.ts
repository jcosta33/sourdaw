import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, startRecording } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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

import { recordedControllerTakeState as state } from '../../../repositories/webMidi/recordedControllerTakeState';
import { bufferRecordedMidiCC } from '../bufferRecordedMidiCC';
import { bufferRecordedMidiNote } from '../bufferRecordedMidiNote';
import { captureRecordedControllerRetirement } from '../captureRecordedControllerRetirement';
import { openRecordedControllerBuffer } from '../openRecordedControllerBuffer';
import { prepareRecordedControllersCommit } from '../prepareRecordedControllersCommit';

const clip = { id: 'owned-controller-clip', startBeat: 4, endBeat: 8 };
function append(value: number): void {
    bufferRecordedMidiCC({ clipId: clip.id, row: { controller: 1, value, beat: 1, channel: 0 } });
}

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

        await executeAppAction(
            { type: 'commitRecording', payload: { clip: { ...provisional, endBeat: 8 } } },
            { shouldCommit: () => false }
        );
        flushAutomergeStorageWrites();

        expect(state.preparedCommitClipIds.has(provisional.id)).toBe(false);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
        expect(midiStore.value?.ccByClipId[provisional.id]).toBeUndefined();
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
        handler.describe(action);
        expect(state.preparedCommitClipIds.has(provisional.id)).toBe(true);

        trackStore.set({ ...trackStore.value!, tracks: [] });
        const result = await handler.execute(action);

        expect(result).toEqual({ status: 'conflict', reason: `Track "${TRACK_ID}" does not exist` });
        expect(state.preparedCommitClipIds.has(provisional.id)).toBe(false);
    });
});
