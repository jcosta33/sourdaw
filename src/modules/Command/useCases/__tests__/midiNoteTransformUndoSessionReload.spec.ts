import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import { midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    projectSyncopatedArpeggio,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { commitActionUndoEntry } from '../commitActionUndoEntry';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

/**
 * Every #7441 MIDI note transform keeps its undo entry in the session history a project reload
 * restores: undo restores the notes the transform read and redo reapplies the notes it wrote,
 * each after a fresh boot loads the saved document and history.
 */

// A conflicted undo tells the user; the notification bus is not part of this harness.
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'midi-note-transform-session-undo';
const TRACK_ID = 'track-keys';
const TRACK_NAME = 'Keys';
const CLIP_ID = 'clip-melody';
const CLIP_NAME = 'Melody';
const TARGET_CLIP_ID = 'clip-target';
const TEMPO = 120;

const MELODY_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'n-a', pitch: 60, startBeat: 0.1, duration: 0.3, velocity: 40, channel: 0 },
    { id: 'n-b', pitch: 64, startBeat: 1.2, duration: 0.6, velocity: 90, channel: 0 },
];
const OVERLAP_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'overlap-a', pitch: 60, startBeat: 0, duration: 1.04, velocity: 100, channel: 0 },
    { id: 'overlap-b', pitch: 60, startBeat: 1, duration: 1, velocity: 96, channel: 0 },
];
const SOURCE_ARTICULATION_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'source-note', pitch: 60, startBeat: 0, duration: 1, velocity: 96, articulation: 'staccato', channel: 0 },
];
const TARGET_ARTICULATION_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'target-note', pitch: 60, startBeat: 0, duration: 1, velocity: 96, articulation: 'legato', channel: 0 },
];
const ARPEGGIO_SOURCE_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'chord-a', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
    { id: 'chord-b', pitch: 64, startBeat: 0, duration: 2, velocity: 92, channel: 0 },
];

const EXPRESSIVE_CHORD_NOTES: MidiClipNoteSnapshot[] = [
    {
        id: 'held-c',
        pitch: 60,
        startBeat: 0,
        duration: 2,
        velocity: 100,
        channel: 1,
        pressure: 12,
        expression: { pressure: [{ offsetBeats: 1, value: 90 }] },
    },
    {
        id: 'held-e',
        pitch: 64,
        startBeat: 0,
        duration: 2,
        velocity: 54,
        channel: 2,
        pressure: 33,
        expression: { slide: [{ offsetBeats: 0.5, value: 40 }] },
    },
    {
        id: 'held-g',
        pitch: 67,
        startBeat: 0,
        duration: 2,
        velocity: 71,
        channel: 3,
        pressure: 64,
        expression: { pitchBend: [{ offsetBeats: 1.5, value: -2048 }] },
    },
];

function clipNotes(clipId = CLIP_ID): MidiClipNoteSnapshot[] {
    return structuredClone(midiStore.value?.notesByClipId[clipId] ?? []);
}

function primeProject(notesByClipId: Record<string, MidiClipNoteSnapshot[]>, withTargetClip = false): void {
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: TRACK_ID, name: TRACK_NAME, kind: 'midi' })],
    });
    for (const clipId of withTargetClip ? [CLIP_ID, TARGET_CLIP_ID] : [CLIP_ID]) {
        if (
            addClip({
                id: clipId,
                trackId: TRACK_ID,
                startBeat: 0,
                endBeat: 8,
                name: clipId === CLIP_ID ? CLIP_NAME : 'Target',
                type: 'midi',
            }) === null
        ) {
            throw new Error(`Expected MIDI clip fixture ${clipId}`);
        }
    }
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: structuredClone(notesByClipId),
        ccByClipId: {},
        pitchBendByClipId: {},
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
function reloadSavedProject(): SavedHistory {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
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

function prepareMelody(): MidiClipNoteSnapshot[] {
    primeProject({ [CLIP_ID]: MELODY_NOTES });
    return clipNotes();
}

type NoteTransformCase = {
    readonly type: string;
    readonly prepare: () => MidiClipNoteSnapshot[];
    readonly action: () => AppAction;
    readonly notes: () => MidiClipNoteSnapshot[];
};

const TRANSFORM_CASES: readonly NoteTransformCase[] = [
    {
        type: 'invertNotes',
        prepare: prepareMelody,
        action: () => ({ type: 'invertNotes', payload: { clipId: CLIP_ID } }),
        notes: () => clipNotes(),
    },
    {
        type: 'retrogradeNotes',
        prepare: prepareMelody,
        action: () => ({ type: 'retrogradeNotes', payload: { clipId: CLIP_ID } }),
        notes: () => clipNotes(),
    },
    {
        type: 'quantizeNotes',
        prepare: prepareMelody,
        action: () => ({
            type: 'quantizeNotes',
            payload: { clipId: CLIP_ID, gridSize: 0.25, strength: 1, swing: 0 },
        }),
        notes: () => clipNotes(),
    },
    {
        type: 'quantizeNoteLengths',
        prepare: prepareMelody,
        action: () => ({
            type: 'quantizeNoteLengths',
            payload: { clipId: CLIP_ID, gridSize: 0.25 },
        }),
        notes: () => clipNotes(),
    },
    {
        type: 'transposeNotes',
        prepare: prepareMelody,
        action: () => ({
            type: 'transposeNotes',
            payload: { clipId: CLIP_ID, semitones: 2 },
        }),
        notes: () => clipNotes(),
    },
    {
        type: 'scaleAllVelocities',
        prepare: prepareMelody,
        action: () => ({
            type: 'scaleAllVelocities',
            payload: { clipId: CLIP_ID, factor: 0.5 },
        }),
        notes: () => clipNotes(),
    },
    {
        type: 'setAllVelocities',
        prepare: prepareMelody,
        action: () => ({
            type: 'setAllVelocities',
            payload: { clipId: CLIP_ID, velocity: 77 },
        }),
        notes: () => clipNotes(),
    },
    {
        type: 'removeShortMidiOverlaps',
        prepare: () => {
            primeProject({ [CLIP_ID]: OVERLAP_NOTES });
            return clipNotes();
        },
        action: () => ({
            type: 'removeShortMidiOverlaps',
            payload: {
                clipId: CLIP_ID,
                maximumOverlapMs: 30,
                expectedTempo: TEMPO,
                expectedTrackId: TRACK_ID,
                trackName: TRACK_NAME,
                expectedTrackFrozen: false,
                clipName: CLIP_NAME,
                expectedClipLocked: false,
                expectedNotes: structuredClone(OVERLAP_NOTES),
            },
        }),
        notes: () => clipNotes(),
    },
    {
        type: 'copyMidiArticulations',
        prepare: () => {
            primeProject(
                {
                    [CLIP_ID]: SOURCE_ARTICULATION_NOTES,
                    [TARGET_CLIP_ID]: TARGET_ARTICULATION_NOTES,
                },
                true
            );
            return clipNotes(TARGET_CLIP_ID);
        },
        action: () => ({
            type: 'copyMidiArticulations',
            payload: {
                trackId: TRACK_ID,
                sourceClipId: CLIP_ID,
                targetClipId: TARGET_CLIP_ID,
                notePairs: [{ sourceNoteId: 'source-note', targetNoteId: 'target-note' }],
                expectedSourceNotes: structuredClone(SOURCE_ARTICULATION_NOTES),
                expectedTargetNotes: structuredClone(TARGET_ARTICULATION_NOTES),
                expectedTrackFrozen: false,
                expectedSourceClipLocked: false,
                expectedTargetClipLocked: false,
            },
        }),
        notes: () => clipNotes(TARGET_CLIP_ID),
    },
    {
        type: 'arpeggiate',
        prepare: () => {
            primeProject({ [CLIP_ID]: ARPEGGIO_SOURCE_NOTES });
            return clipNotes();
        },
        action: () => {
            const projection = projectSyncopatedArpeggio({ notes: ARPEGGIO_SOURCE_NOTES });
            if (!projection) {
                throw new Error('Expected a syncopated arpeggio projection');
            }
            const addedNotes = projection.addedNotes.map((note, index) => ({
                id: `arp-${String(index)}`,
                ...note,
            }));
            return {
                type: 'arpeggiate',
                payload: {
                    clipId: CLIP_ID,
                    pattern: 'up',
                    rate: 8,
                    octaves: 1,
                    gate: 50,
                    expectedTrackId: TRACK_ID,
                    trackName: TRACK_NAME,
                    expectedTrackFrozen: false,
                    clipName: CLIP_NAME,
                    expectedClipLocked: false,
                    expectedNotes: structuredClone(ARPEGGIO_SOURCE_NOTES),
                    addedNotes,
                },
            };
        },
        notes: () => clipNotes(),
    },
    {
        type: 'arpeggiate',
        prepare: () => {
            primeProject({ [CLIP_ID]: EXPRESSIVE_CHORD_NOTES });
            return clipNotes();
        },
        action: () => ({ type: 'arpeggiate', payload: { clipId: CLIP_ID, pattern: 'random' } }),
        notes: () => clipNotes(),
    },
];

describe('MIDI note transform undo entries in the history a project reload restores', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('midi note transform session undo');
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

    it.each(TRANSFORM_CASES)(
        'restores, undoes and redoes a saved $type entry across project reloads',
        async (candidate) => {
            const before = candidate.prepare();
            await executeAppAction(candidate.action());
            const written = candidate.notes();
            expect(written).not.toEqual(before);

            expect(liveTypes('past')).toEqual([candidate.type]);
            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual([candidate.type]);

            reloadSavedProject();
            expect(liveTypes('past')).toEqual([candidate.type]);
            expect(candidate.notes()).toEqual(written);

            expect((await undo()).headConsumed).toBe(true);
            expect(candidate.notes()).toEqual(before);
            expect(liveTypes('future')).toEqual([candidate.type]);

            const afterUndo = reloadSavedProject();
            expect(typesOf(afterUndo.future)).toEqual([candidate.type]);
            expect(candidate.notes()).toEqual(before);

            await redo();
            expect(candidate.notes()).toEqual(written);
        }
    );

    it('makes a direct arpeggio one edit that undo and redo step through exactly', async () => {
        primeProject({ [CLIP_ID]: EXPRESSIVE_CHORD_NOTES });
        const original = clipNotes();
        await executeAppAction({ type: 'transposeNotes', payload: { clipId: CLIP_ID, semitones: 2 } });
        const transposed = clipNotes();

        await executeAppAction({ type: 'arpeggiate', payload: { clipId: CLIP_ID } });
        const arpeggiated = clipNotes();

        expect(arpeggiated.map((note) => note.pitch).slice(0, 4)).toEqual([62, 66, 69, 62]);
        expect(liveTypes('past')).toEqual(['transposeNotes', 'arpeggiate']);

        expect((await undo()).headConsumed).toBe(true);
        expect(clipNotes()).toEqual(transposed);
        expect((await undo()).headConsumed).toBe(true);
        expect(clipNotes()).toEqual(original);

        await redo();
        expect(clipNotes()).toEqual(transposed);
        await redo();
        expect(clipNotes()).toEqual(arpeggiated);
    });

    /** Makes an empty alternative active, so the track holds the clip only in an inactive one. */
    async function switchAwayFromClip(): Promise<void> {
        await executeAppAction(
            {
                type: 'createTrackAlternative',
                payload: { trackId: TRACK_ID, name: 'Alternative 2', duplicateActive: false },
            },
            { skipUndo: true }
        );
        expect(trackStore.value?.tracks[0]?.clips).toEqual([]);
    }

    it('arpeggiates a clip held only by an inactive alternative and steps it back and forth', async () => {
        primeProject({ [CLIP_ID]: EXPRESSIVE_CHORD_NOTES });
        const original = clipNotes();
        await switchAwayFromClip();

        await executeAppAction({ type: 'arpeggiate', payload: { clipId: CLIP_ID } });
        const arpeggiated = clipNotes();
        expect(arpeggiated.map((note) => note.pitch).slice(0, 4)).toEqual([60, 64, 67, 60]);

        reloadSavedProject();
        expect((await undo()).headConsumed).toBe(true);
        expect(clipNotes()).toEqual(original);
        await redo();
        expect(clipNotes()).toEqual(arpeggiated);
    });

    it('undoes a quantize on a clip that has since moved into an inactive alternative', async () => {
        primeProject({ [CLIP_ID]: MELODY_NOTES });
        const original = clipNotes();
        await executeAppAction({
            type: 'quantizeNotes',
            payload: { clipId: CLIP_ID, gridSize: 0.25, strength: 1, swing: 0 },
        });
        expect(clipNotes()).not.toEqual(original);
        await switchAwayFromClip();

        expect((await undo()).headConsumed).toBe(true);
        expect(clipNotes()).toEqual(original);
    });

    it('refuses to undo a quantize over a held clip whose notes changed since', async () => {
        primeProject({ [CLIP_ID]: MELODY_NOTES });
        await executeAppAction({
            type: 'quantizeNotes',
            payload: { clipId: CLIP_ID, gridSize: 0.25, strength: 1, swing: 0 },
        });
        await switchAwayFromClip();
        const changed = clipNotes().map((note) => ({ ...note, velocity: 1 }));
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { [CLIP_ID]: changed },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();

        await undo();

        expect(clipNotes()).toEqual(changed);
    });

    it('records no history entry when there are no notes to arpeggiate', async () => {
        primeProject({ [CLIP_ID]: [] });

        await executeAppAction({ type: 'arpeggiate', payload: { clipId: CLIP_ID } });

        expect(liveTypes('past')).toEqual([]);
        expect(clipNotes()).toEqual([]);
    });

    it('keeps the inverse-less legacy arpeggiate entry and older history reachable after reload', async () => {
        primeProject({ [CLIP_ID]: MELODY_NOTES });
        await executeAppAction({
            type: 'renameTrack',
            payload: { trackId: TRACK_ID, name: 'Lead' },
        });
        // Sessions saved before a direct arpeggio described an inverse hold this shape.
        commitActionUndoEntry({
            action: { type: 'arpeggiate', payload: { clipId: CLIP_ID, pattern: 'up' } },
            inverseAction: null,
            label: 'Arpeggiate (up)',
        });
        const trackName = (): string | undefined =>
            trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.name;
        expect(trackName()).toBe('Lead');

        expect(liveTypes('past')).toEqual(['renameTrack', 'arpeggiate']);
        expect(undoStore.value?.past.at(-1)).toMatchObject({
            action: { type: 'arpeggiate' },
            inverseAction: null,
        });

        stampSessionUndoWitness();
        expect(typesOf(savedHistory().past)).toEqual(['renameTrack', 'arpeggiate']);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['renameTrack', 'arpeggiate']);

        expect((await undo()).headConsumed).toBe(true);
        expect(trackName()).toBe(TRACK_NAME);
    });
});
