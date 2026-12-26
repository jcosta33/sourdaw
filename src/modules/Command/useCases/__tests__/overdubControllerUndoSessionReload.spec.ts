import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, getArrangementHandlers, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    getWebMidiInputHandlers,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { internalReplayOwnerValidationByActionType } from '../../models/InternalReplayOwnerValidation';
import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executableAppActionDescriptors } from '../executableAppActionRegistry';
import { executeAppAction } from '../executeAppAction';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

/**
 * An overdub controller pass is an undoable project edit like any other: its saved entry and
 * the history beneath it survive a project reload, and its inverse removes exactly the rows
 * the pass wrote after a fresh boot loads the saved document and history.
 */

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'overdub-controller-session-undo';
const TRACK_ID = 'track-controllers';
const CLIP_ID = 'clip-controllers';
const TRACK_NAME = 'Controllers';
const TEMPO = 120;

const earlierCc = { id: 'earlier-cc', controller: 1, value: 40, beat: 0, channel: 0 };
const earlierBend = { id: 'earlier-bend', value: -200, beat: 0, channel: 0 };
const overdubCc = { id: 'overdub-cc', controller: 74, value: 96, beat: 2, channel: 0 };
const overdubBend = { id: 'overdub-bend', value: 1500, beat: 2.5, channel: 0 };

type AppendAction = Extract<AppAction, { type: 'appendOverdubControllers' }>;
type RemoveAction = Extract<AppAction, { type: 'removeOverdubControllers' }>;
type AppendClip = AppendAction['payload']['clips'][number];
type RemoveClip = RemoveAction['payload']['clips'][number];

const cc = (id: string, beat = 2): AppendClip['cc'][number] => ({
    id,
    controller: 1,
    value: 64,
    beat,
    channel: 0,
});
const bend = (id: string, beat = 2): AppendClip['pitchBend'][number] => ({ id, value: 100, beat, channel: 0 });
const note = (id: string, startBeat = 0) => ({
    id,
    pitch: 60,
    startBeat,
    duration: 0.5,
    velocity: 100,
    channel: 0,
});

function appendEntry(
    forwardClips: readonly AppendClip[],
    inverseClips: readonly RemoveClip[]
): HandlerSessionActionEntry {
    return {
        action: { type: 'appendOverdubControllers', payload: { clips: forwardClips } },
        inverseAction: { type: 'removeOverdubControllers', payload: { clips: inverseClips } },
    };
}

function removeClip(
    clipId: string,
    ccIds: readonly string[],
    pitchBendIds: readonly string[],
    extra: Partial<RemoveClip> = {}
): RemoveClip {
    return {
        clipId,
        ccIds: [...ccIds],
        pitchBendIds: [...pitchBendIds],
        ccListExisted: true,
        pitchBendListExisted: true,
        ...extra,
    };
}

function validControllerEntry(): HandlerSessionActionEntry {
    return appendEntry(
        [{ clipId: CLIP_ID, cc: [cc(overdubCc.id)], pitchBend: [bend(overdubBend.id)] }],
        [removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id])]
    );
}

function ccIdsInStore(): string[] {
    return (midiStore.value?.ccByClipId[CLIP_ID] ?? []).map((row) => row.id);
}

function pitchBendIdsInStore(): string[] {
    return (midiStore.value?.pitchBendByClipId[CLIP_ID] ?? []).map((row) => row.id);
}

function trackColor(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.color;
}

function primeProject(): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: TRACK_ID, name: TRACK_NAME, kind: 'midi' })],
    });
    if (
        addClip({
            id: CLIP_ID,
            trackId: TRACK_ID,
            startBeat: 0,
            endBeat: 8,
            name: 'Controllers',
            type: 'midi',
        }) === null
    ) {
        throw new Error(`Expected MIDI clip fixture ${CLIP_ID}`);
    }
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {},
        ccByClipId: { [CLIP_ID]: [structuredClone(earlierCc)] },
        pitchBendByClipId: { [CLIP_ID]: [structuredClone(earlierBend)] },
    });
    transportStore.set({ ...defaultTransportState, tempo: TEMPO });
    flushAutomergeStorageWrites();
    reconcile();
}

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

/** The handler set a boot registers; deferred, the saved history waits for its project to be installed. */
function registerProduction(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(
        [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiNoteTransformHandlers(),
            getChordTrackHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
            getWebMidiInputHandlers(),
        ],
        { deferSessionRestore }
    );
}

type SavedHistory = { past: unknown[]; future: unknown[] };

function isSavedHistory(value: unknown): value is SavedHistory {
    return isRecord(value) && Array.isArray(value.past) && Array.isArray(value.future);
}

function savedHistory(): SavedHistory {
    const value: unknown = JSON.parse(sessionStorage.getItem(UNDO_SESSION_KEY) ?? 'null');
    if (!isSavedHistory(value)) {
        throw new Error('Expected a saved undo history');
    }
    return value;
}

function typesOf(entries: readonly unknown[]): string[] {
    return entries.map((entry) => {
        const action = isRecord(entry) ? entry.action : undefined;
        return isRecord(action) && typeof action.type === 'string' ? action.type : 'unknown';
    });
}

function liveTypes(side: 'past' | 'future'): string[] {
    return (undoStore.value?.[side] ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

/** A project reload: the saved document and history return into a fresh boot that restores the history. */
function reloadSavedProject(rewrite?: (saved: unknown) => unknown): SavedHistory {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    if (rewrite) {
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        if (raw) {
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(rewrite(JSON.parse(raw))));
        }
    }
    const history = savedHistory();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    clearUndoHistory();
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    registerProduction();
    reconcile();
    return history;
}

function tamperInverseCcIds(entry: Record<string, unknown>): Record<string, unknown> {
    const inverseAction = entry.inverseAction;
    if (!isRecord(inverseAction) || !isRecord(inverseAction.payload) || !Array.isArray(inverseAction.payload.clips)) {
        throw new Error('Expected the saved inverse action');
    }
    const clips = inverseAction.payload.clips.map((clip) => {
        if (!isRecord(clip) || !Array.isArray(clip.ccIds)) {
            throw new Error('Expected the saved inverse clip ids');
        }
        return { ...clip, ccIds: [...clip.ccIds, 'forged-cc'] };
    });
    return {
        ...entry,
        inverseAction: { ...inverseAction, payload: { ...inverseAction.payload, clips } },
    };
}

describe('overdub controller undo entries in the history a project reload restores', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('overdub controller session undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        registerProduction();
        transportStore.set({ ...defaultTransportState, tempo: TEMPO });
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        setTrackStoreState(defaultTrackState);
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    it('keeps a controller overdub entry and the older edit reachable across a reload', async () => {
        primeProject();
        expect(ccIdsInStore()).toEqual(['earlier-cc']);
        expect(pitchBendIdsInStore()).toEqual(['earlier-bend']);
        const originalColor = trackColor();

        await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
        await executeAppAction({
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: CLIP_ID,
                        cc: [structuredClone(overdubCc)],
                        pitchBend: [structuredClone(overdubBend)],
                    },
                ],
            },
        });

        expect(ccIdsInStore()).toEqual(['earlier-cc', 'overdub-cc']);
        expect(pitchBendIdsInStore()).toEqual(['earlier-bend', 'overdub-bend']);
        expect(liveTypes('past')).toEqual(['setTrackColor', 'appendOverdubControllers']);
        stampSessionUndoWitness();
        expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'appendOverdubControllers']);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['setTrackColor', 'appendOverdubControllers']);
        expect(ccIdsInStore()).toEqual(['earlier-cc', 'overdub-cc']);
        expect(pitchBendIdsInStore()).toEqual(['earlier-bend', 'overdub-bend']);
        expect(trackColor()).toBe('#ff5500');

        expect((await undo()).headConsumed).toBe(true);
        expect(ccIdsInStore()).toEqual(['earlier-cc']);
        expect(pitchBendIdsInStore()).toEqual(['earlier-bend']);
        expect(trackColor()).toBe('#ff5500');

        expect((await undo()).headConsumed).toBe(true);
        expect(trackColor()).toBe(originalColor);
        expect(liveTypes('past')).toEqual([]);

        await redo();
        expect(trackColor()).toBe('#ff5500');
        await redo();
        expect(ccIdsInStore()).toEqual(['earlier-cc', 'overdub-cc']);
        expect(pitchBendIdsInStore()).toEqual(['earlier-bend', 'overdub-bend']);
        expect(liveTypes('past')).toEqual(['setTrackColor', 'appendOverdubControllers']);
    });

    it('drops a tampered overdub entry and the older history behind it on reload', async () => {
        primeProject();
        await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
        await executeAppAction({
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: CLIP_ID,
                        cc: [structuredClone(overdubCc)],
                        pitchBend: [structuredClone(overdubBend)],
                    },
                ],
            },
        });
        stampSessionUndoWitness();
        expect(typesOf(savedHistory().past)).toEqual(['setTrackColor', 'appendOverdubControllers']);

        reloadSavedProject((saved) => {
            if (!isRecord(saved) || !Array.isArray(saved.past)) {
                return saved;
            }
            const tamperedPast = saved.past.map((entry, index) => {
                if (index !== 1 || !isRecord(entry)) {
                    return entry;
                }
                return tamperInverseCcIds(entry);
            });
            return { ...saved, past: tamperedPast };
        });

        expect(liveTypes('past')).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        expect(ccIdsInStore()).toEqual(['earlier-cc', 'overdub-cc']);
        expect(pitchBendIdsInStore()).toEqual(['earlier-bend', 'overdub-bend']);
        expect(trackColor()).toBe('#ff5500');
    });

    describe('session replay contracts', () => {
        it('registers owner-validated forward and internal replay contracts without widening executable discovery', () => {
            const contracts = getInternalUndoSessionReplayContracts();
            const appendContract = contracts.find((contract) => contract.actionType === 'appendOverdubControllers');
            const removeContract = contracts.find((contract) => contract.actionType === 'removeOverdubControllers');

            expect(appendContract).toMatchObject({ role: 'forward', operationVersion: 1 });
            expect(appendContract?.validateEntry).toBeTypeOf('function');
            expect(removeContract).toMatchObject({ role: 'internal-replay', operationVersion: 1 });
            expect(internalReplayOwnerValidationByActionType.removeOverdubControllers).toBe('required');

            const executableTypes = executableAppActionDescriptors.map((descriptor) => descriptor.actionType);
            expect(executableTypes).not.toContain('appendOverdubControllers');
            expect(executableTypes).not.toContain('removeOverdubControllers');
        });
    });

    describe('appendOverdubControllers session entry validation', () => {
        const validateEntry = getWebMidiInputHandlers().appendOverdubControllers.validateSessionEntry;

        it('accepts a coherent recorded controller pass', () => {
            expect(validateEntry?.(validControllerEntry())).toBe(true);
        });

        it('accepts an inverse noteIds subsequence and an inverse that omits noteIds for already-present notes', () => {
            const entry = appendEntry(
                [
                    {
                        clipId: CLIP_ID,
                        notes: [note('note-a', 0), note('note-b', 1)],
                        cc: [cc(overdubCc.id)],
                        pitchBend: [bend(overdubBend.id)],
                    },
                ],
                [
                    removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id], {
                        noteIds: ['note-b'],
                        notesListExisted: true,
                    }),
                ]
            );
            expect(validateEntry?.(entry)).toBe(true);

            const omittedNoteIds = appendEntry(
                [
                    {
                        clipId: CLIP_ID,
                        notes: [note('note-a', 0)],
                        cc: [cc(overdubCc.id)],
                        pitchBend: [bend(overdubBend.id)],
                    },
                ],
                [removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id])]
            );
            expect(validateEntry?.(omittedNoteIds)).toBe(true);
        });

        it('rejects an inverse cc id that is not in the forward pass', () => {
            const entry = appendEntry(
                [{ clipId: CLIP_ID, cc: [cc(overdubCc.id)], pitchBend: [bend(overdubBend.id)] }],
                [removeClip(CLIP_ID, [overdubCc.id, 'forged-cc'], [overdubBend.id])]
            );
            expect(validateEntry?.(entry)).toBe(false);
        });

        it('rejects inverse ids reordered from the forward pass', () => {
            const entry = appendEntry(
                [
                    {
                        clipId: CLIP_ID,
                        cc: [cc('cc-first'), cc('cc-second')],
                        pitchBend: [bend('bend-first'), bend('bend-second')],
                    },
                ],
                [removeClip(CLIP_ID, ['cc-second', 'cc-first'], ['bend-second', 'bend-first'])]
            );
            expect(validateEntry?.(entry)).toBe(false);
        });

        it('rejects a duplicate forward clipId and a duplicate inverse clipId', () => {
            const duplicateForward = appendEntry(
                [
                    { clipId: CLIP_ID, cc: [cc('cc-a')], pitchBend: [] },
                    { clipId: CLIP_ID, cc: [cc('cc-b')], pitchBend: [] },
                ],
                [removeClip(CLIP_ID, ['cc-a'], [])]
            );
            expect(validateEntry?.(duplicateForward)).toBe(false);

            const duplicateInverse = appendEntry(
                [{ clipId: CLIP_ID, cc: [cc('cc-a'), cc('cc-b')], pitchBend: [] }],
                [removeClip(CLIP_ID, ['cc-a'], []), removeClip(CLIP_ID, ['cc-b'], [])]
            );
            expect(validateEntry?.(duplicateInverse)).toBe(false);
        });

        it('rejects a notes mismatch', () => {
            const mismatchedNotes = appendEntry(
                [
                    {
                        clipId: CLIP_ID,
                        notes: [note('note-a', 0)],
                        cc: [cc(overdubCc.id)],
                        pitchBend: [bend(overdubBend.id)],
                    },
                ],
                [
                    removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id], {
                        noteIds: ['forged-note'],
                        notesListExisted: true,
                    }),
                ]
            );
            expect(validateEntry?.(mismatchedNotes)).toBe(false);

            const reorderedNotes = appendEntry(
                [
                    {
                        clipId: CLIP_ID,
                        notes: [note('note-a', 0), note('note-b', 1)],
                        cc: [cc(overdubCc.id)],
                        pitchBend: [bend(overdubBend.id)],
                    },
                ],
                [
                    removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id], {
                        noteIds: ['note-b', 'note-a'],
                        notesListExisted: true,
                    }),
                ]
            );
            expect(validateEntry?.(reorderedNotes)).toBe(false);

            const noteIdsWithoutForwardNotes = appendEntry(
                [{ clipId: CLIP_ID, cc: [cc(overdubCc.id)], pitchBend: [bend(overdubBend.id)] }],
                [
                    removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id], {
                        noteIds: ['note-a'],
                        notesListExisted: true,
                    }),
                ]
            );
            expect(validateEntry?.(noteIdsWithoutForwardNotes)).toBe(false);

            const emptyPresentNoteIds = appendEntry(
                [
                    {
                        clipId: CLIP_ID,
                        notes: [note('note-a', 0)],
                        cc: [cc(overdubCc.id)],
                        pitchBend: [bend(overdubBend.id)],
                    },
                ],
                [
                    removeClip(CLIP_ID, [overdubCc.id], [overdubBend.id], {
                        noteIds: [],
                        notesListExisted: true,
                    }),
                ]
            );
            expect(validateEntry?.(emptyPresentNoteIds)).toBe(false);
        });

        it('rejects a noop forward pass, an empty inverse and a zero-removal inverse clip', () => {
            expect(validateEntry?.(appendEntry([{ clipId: CLIP_ID, cc: [], pitchBend: [] }], []))).toBe(false);
            expect(validateEntry?.(appendEntry([{ clipId: CLIP_ID, cc: [cc(overdubCc.id)], pitchBend: [] }], []))).toBe(
                false
            );
            expect(
                validateEntry?.(
                    appendEntry(
                        [{ clipId: CLIP_ID, cc: [cc(overdubCc.id)], pitchBend: [] }],
                        [removeClip(CLIP_ID, [], [])]
                    )
                )
            ).toBe(false);
        });

        it('rejects a redoAction, the wrong action type and malformed payloads', () => {
            const withRedo: HandlerSessionActionEntry = {
                ...validControllerEntry(),
                redoAction: structuredClone(validControllerEntry().action),
            };
            expect(validateEntry?.(withRedo)).toBe(false);

            const wrongType: HandlerSessionActionEntry = {
                action: { type: 'removeOverdubControllers', payload: { clips: [] } },
                inverseAction: { type: 'removeOverdubControllers', payload: { clips: [] } },
            };
            expect(validateEntry?.(wrongType)).toBe(false);
            const malformedInverse = {
                action: {
                    type: 'appendOverdubControllers',
                    payload: { clips: [{ clipId: CLIP_ID, cc: [cc(overdubCc.id)], pitchBend: [] }] },
                },
                inverseAction: {
                    type: 'removeOverdubControllers',
                    payload: { clips: [{ clipId: CLIP_ID, ccIds: [overdubCc.id], pitchBendIds: [] }] },
                },
            } as unknown as HandlerSessionActionEntry;
            expect(validateEntry?.(malformedInverse)).toBe(false);
        });
    });

    describe('removeOverdubControllers session action arguments', () => {
        const validateArguments = getWebMidiInputHandlers().removeOverdubControllers.validateSessionActionArguments;

        it('accepts a well-formed remove payload', () => {
            expect(
                validateArguments?.({
                    clips: [
                        {
                            clipId: CLIP_ID,
                            noteIds: ['note-a'],
                            notesListExisted: true,
                            ccIds: ['cc-a'],
                            pitchBendIds: ['bend-a'],
                            ccListExisted: true,
                            pitchBendListExisted: false,
                        },
                    ],
                })
            ).toBe(true);
        });

        it.each([
            ['a missing list-existed flag', { clips: [{ clipId: CLIP_ID, ccIds: [], pitchBendIds: [] }] }],
            [
                'a non-string row id',
                {
                    clips: [
                        {
                            clipId: CLIP_ID,
                            ccIds: [4],
                            pitchBendIds: [],
                            ccListExisted: true,
                            pitchBendListExisted: true,
                        },
                    ],
                },
            ],
            [
                'noteIds without notesListExisted',
                {
                    clips: [
                        {
                            clipId: CLIP_ID,
                            noteIds: ['note-a'],
                            ccIds: [],
                            pitchBendIds: [],
                            ccListExisted: true,
                            pitchBendListExisted: true,
                        },
                    ],
                },
            ],
        ])('rejects %s', (_name, payload) => {
            expect(validateArguments?.(payload)).toBe(false);
        });
    });
});
