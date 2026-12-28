import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { defaultMidiStoreState, midiStore } from '../../../stores/midiStore';
import { handleAppendOverdubControllers } from '../handleAppendOverdubControllers';
import { handleRemoveOverdubControllers } from '../handleRemoveOverdubControllers';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const TRACK_ID = 'track-midi';
const CLIP_ID = 'clip-recorded';

type StoredEntry = Record<string, unknown>;
type StoredSession = { past: StoredEntry[]; future: StoredEntry[] };

function registerHandlers(): void {
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
}

function reload(): void {
    clearHandlerRegistry();
    registerHandlers();
}

function readStoredSession(): StoredSession {
    const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
    if (raw === null) {
        return { past: [], future: [] };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.past) || !Array.isArray(parsed.future)) {
        throw new TypeError('Expected stored session mirror to contain past and future arrays');
    }
    const past = parsed.past.filter(isRecord);
    const future = parsed.future.filter(isRecord);
    return { past, future };
}

async function awaitStoredPastLabels(labels: readonly string[]): Promise<void> {
    await vi.waitFor(() => {
        const session = readStoredSession();
        expect(session.past.map((entry) => entry.label)).toEqual(labels);
    });
}

function tamperLatestEntry(edit: (entry: StoredEntry) => void): void {
    const session = readStoredSession();
    const latest = session.past[session.past.length - 1];
    if (!latest) {
        throw new Error('Expected at least one stored past entry');
    }
    edit(latest);
    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(session));
}

function recordedClipSnapshot() {
    return {
        id: CLIP_ID,
        trackId: TRACK_ID,
        name: 'Take 1',
        startBeat: 0,
        endBeat: 4,
        type: 'midi' as const,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
}

function initialNote() {
    return { id: 'note-initial', pitch: 60, startBeat: 0.5, duration: 1, velocity: 100, channel: 0 };
}

function overdubNote() {
    return { id: 'note-overdub', pitch: 64, startBeat: 1.5, duration: 0.5, velocity: 96, channel: 0 };
}

function overdubCc() {
    return { id: 'cc-overdub', controller: 1, value: 90, beat: 1.5, channel: 0 };
}

function overdubPitchBend() {
    return { id: 'bend-overdub', value: 2048, beat: 2.0, channel: 0 };
}

describe('overdub session mirror replay across reload', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        fillActionDispatchRegisteredPorts();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('overdub session replay');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setArrangementEventBus(createEventBus());
        clearHandlerRegistry();
        registerHandlers();
        clearUndoHistory();
        resetActionReplayAuthority();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi' })],
            selectedTrackId: TRACK_ID,
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        setTrackStoreState(structuredClone(defaultTrackState));
        takeLaneStore.set({ lanes: [] });
        midiStore.set(structuredClone(defaultMidiStoreState));
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    async function recordCommitThenOverdub(): Promise<void> {
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { [CLIP_ID]: [initialNote()] },
        });
        flushAutomergeStorageWrites();

        await executeAppAction({
            type: 'commitRecording',
            payload: { clip: recordedClipSnapshot() },
        });
        await executeAppAction({
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: CLIP_ID,
                        notes: [overdubNote()],
                        cc: [overdubCc()],
                        pitchBend: [overdubPitchBend()],
                    },
                ],
            },
        });
        flushAutomergeStorageWrites();
        await awaitStoredPastLabels(['Record clip "Take 1"', 'Record overdub']);
    }

    it('restores commitRecording and appendOverdubControllers across reload and replays Undo/Redo in order', async () => {
        await recordCommitThenOverdub();

        reload();

        expect(undoStore.value?.past).toHaveLength(2);
        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Record clip "Take 1"', 'Record overdub']);

        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[CLIP_ID]).toEqual([initialNote()]);
        expect(midiStore.value?.ccByClipId[CLIP_ID]).toBeUndefined();
        expect(midiStore.value?.pitchBendByClipId[CLIP_ID]).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(1);
        expect(undoStore.value?.future).toHaveLength(1);

        await undo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.clips).toEqual([]);
        expect(midiStore.value?.notesByClipId[CLIP_ID]).toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(2);

        await redo();
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.clips).toHaveLength(1);
        expect(midiStore.value?.notesByClipId[CLIP_ID]).toEqual([initialNote()]);

        await redo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.notesByClipId[CLIP_ID]).toEqual([initialNote(), overdubNote()]);
        expect(midiStore.value?.ccByClipId[CLIP_ID]).toEqual([overdubCc()]);
        expect(midiStore.value?.pitchBendByClipId[CLIP_ID]).toEqual([overdubPitchBend()]);
    });

    it.each([
        {
            tamper: 'mismatched noteIds',
            edit: (entry: StoredEntry) => {
                if (!isRecord(entry.inverseAction) || !isRecord(entry.inverseAction.payload)) {
                    throw new Error('Expected inverseAction payload');
                }
                const clips = entry.inverseAction.payload.clips;
                if (!Array.isArray(clips) || !isRecord(clips[0])) {
                    throw new Error('Expected inverse clip entry');
                }
                clips[0].noteIds = ['note-foreign'];
            },
        },
        {
            tamper: 'foreign ccIds',
            edit: (entry: StoredEntry) => {
                if (!isRecord(entry.inverseAction) || !isRecord(entry.inverseAction.payload)) {
                    throw new Error('Expected inverseAction payload');
                }
                const clips = entry.inverseAction.payload.clips;
                if (!Array.isArray(clips) || !isRecord(clips[0])) {
                    throw new Error('Expected inverse clip entry');
                }
                clips[0].ccIds = ['cc-foreign'];
            },
        },
        {
            tamper: 'missing notesListExisted',
            edit: (entry: StoredEntry) => {
                if (!isRecord(entry.inverseAction) || !isRecord(entry.inverseAction.payload)) {
                    throw new Error('Expected inverseAction payload');
                }
                const clips = entry.inverseAction.payload.clips;
                if (!Array.isArray(clips) || !isRecord(clips[0])) {
                    throw new Error('Expected inverse clip entry');
                }
                delete clips[0].notesListExisted;
            },
        },
        {
            tamper: 'unexpected redoAction',
            edit: (entry: StoredEntry) => {
                entry.redoAction = entry.action;
                entry.redoActionOperationVersion = entry.actionOperationVersion;
            },
        },
        {
            tamper: 'invalid removeOverdubControllers payload',
            edit: (entry: StoredEntry) => {
                if (!isRecord(entry.inverseAction)) {
                    throw new Error('Expected inverseAction');
                }
                entry.inverseAction.payload = { clips: [{ clipId: CLIP_ID }] };
            },
        },
    ])(
        'rejects a tampered overdub session entry with $tamper on reload, and the older history with it',
        async ({ edit }) => {
            await recordCommitThenOverdub();
            tamperLatestEntry(edit);

            reload();

            expect(undoStore.value?.past).toEqual([]);
        }
    );

    it('rejects invalid removeOverdubControllers arguments and malformed appendOverdubControllers entries directly', () => {
        expect(handleRemoveOverdubControllers.validateSessionActionArguments?.({ clips: [{ clipId: CLIP_ID }] })).toBe(
            false
        );
        expect(
            handleRemoveOverdubControllers.validateSessionActionArguments?.({
                clips: [
                    {
                        clipId: CLIP_ID,
                        noteIds: ['note-overdub'],
                        notesListExisted: true,
                        ccIds: ['cc-overdub'],
                        pitchBendIds: [],
                        ccListExisted: false,
                        pitchBendListExisted: false,
                    },
                ],
            })
        ).toBe(true);

        expect(
            handleAppendOverdubControllers.validateSessionEntry?.({
                action: {
                    type: 'appendOverdubControllers',
                    payload: { clips: [{ clipId: CLIP_ID, cc: [overdubCc()], pitchBend: [] }] },
                },
                inverseAction: {
                    type: 'removeOverdubControllers',
                    payload: {
                        clips: [
                            {
                                clipId: CLIP_ID,
                                noteIds: ['note-overdub'],
                                notesListExisted: true,
                                ccIds: ['cc-overdub'],
                                pitchBendIds: [],
                                ccListExisted: false,
                                pitchBendListExisted: false,
                            },
                        ],
                    },
                },
            })
        ).toBe(false);
    });
});
