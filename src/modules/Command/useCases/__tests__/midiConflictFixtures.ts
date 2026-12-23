import { expect } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { type GrooveTemplateActionSnapshot, type MidiClipNoteSnapshot } from '#/modules/MIDI/events';
import {
    defaultGrooveTemplateState,
    defaultMidiStoreState,
    grooveTemplateStore,
    midiStore,
} from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { getCommandHandler } from '../getCommandHandler';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

const TRACK_ID = 'midi-conflict-track';
const CLIP_ID = 'midi-conflict-clip';
const SOURCE_CLIP_ID = 'midi-conflict-source';
const LOCKED_CLIP_ID = 'midi-conflict-locked';
const TEMPLATE_LOCAL = 'midi-conflict-local';
const TEMPLATE_PEER = 'midi-conflict-peer';

const BASE_NOTE: MidiClipNoteSnapshot = {
    id: 'n-base-1',
    pitch: 60,
    startBeat: 0,
    duration: 0.5,
    velocity: 100,
    probability: 1,
};

const PEER_NOTE: MidiClipNoteSnapshot = {
    ...BASE_NOTE,
    pitch: 67,
};

const LOCKED_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'lock-1', pitch: 60, startBeat: 0.13, duration: 0.37, velocity: 100, probability: 1 },
    { id: 'lock-2', pitch: 67, startBeat: 0.62, duration: 0.19, velocity: 80, probability: 1 },
];

const SWUNG_NOTES: MidiClipNoteSnapshot[] = [
    { id: 'sw-1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100, probability: 1 },
    { id: 'sw-2', pitch: 60, startBeat: 0.3, duration: 0.25, velocity: 90, probability: 1 },
    { id: 'sw-3', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100, probability: 1 },
    { id: 'sw-4', pitch: 60, startBeat: 0.8, duration: 0.25, velocity: 90, probability: 1 },
];

const LOCAL_TEMPLATE: GrooveTemplateActionSnapshot = {
    id: TEMPLATE_LOCAL,
    name: 'Local Groove',
    schemaVersion: 1,
    subdivision: '1/16',
    slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
    provenance: { type: 'user', sourceId: TEMPLATE_LOCAL },
};

const PEER_TEMPLATE: GrooveTemplateActionSnapshot = {
    id: TEMPLATE_PEER,
    name: 'Peer Groove',
    schemaVersion: 1,
    subdivision: '1/16',
    slots: [{ index: 2, timingOffset: -0.1, dynamicsOffset: 0.1 }],
    provenance: { type: 'user', sourceId: TEMPLATE_PEER },
};

type Snapshot = {
    tracks: typeof trackStore.value;
    midi: typeof midiStore.value;
    grooves: typeof grooveTemplateStore.value;
};

function captureSnapshot(): Snapshot {
    return {
        tracks: structuredClone(trackStore.value),
        midi: structuredClone(midiStore.value),
        grooves: structuredClone(grooveTemplateStore.value),
    };
}

function restoreSnapshot(snapshot: Snapshot): void {
    setTrackStoreState(snapshot.tracks ?? { ...defaultTrackState, tracks: [] });
    midiStore.set(snapshot.midi ?? structuredClone(defaultMidiStoreState));
    grooveTemplateStore.set(snapshot.grooves ?? structuredClone(defaultGrooveTemplateState));
}

function seedMidiWorld(options?: { readonly clipLocked?: boolean; readonly trackFrozen?: boolean }): void {
    const track = {
        ...createTrack({ id: TRACK_ID, name: 'MIDI', kind: 'midi' }),
        frozen: options?.trackFrozen === true,
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [track] });
    addClip({
        id: CLIP_ID,
        trackId: TRACK_ID,
        startBeat: 0,
        endBeat: 4,
        name: 'Clip',
        type: 'midi',
        locked: options?.clipLocked === true,
    });
    addClip({
        id: SOURCE_CLIP_ID,
        trackId: TRACK_ID,
        startBeat: 4,
        endBeat: 8,
        name: 'Source',
        type: 'midi',
    });
    addClip({
        id: LOCKED_CLIP_ID,
        trackId: TRACK_ID,
        startBeat: 8,
        endBeat: 12,
        name: 'Locked',
        type: 'midi',
        locked: true,
    });
    midiStore.set({
        notesByClipId: {
            [CLIP_ID]: [structuredClone(PEER_NOTE)],
            [SOURCE_CLIP_ID]: [structuredClone(BASE_NOTE)],
            [LOCKED_CLIP_ID]: structuredClone(LOCKED_NOTES),
        },
        ccByClipId: {
            [LOCKED_CLIP_ID]: [{ id: 'cc-lock-1', controller: 1, value: 64, beat: 0, channel: 0 }],
        },
        pitchBendByClipId: {},
    });
    grooveTemplateStore.set({
        templates: [
            ...structuredClone(defaultGrooveTemplateState.templates),
            structuredClone(LOCAL_TEMPLATE),
            structuredClone(PEER_TEMPLATE),
        ],
        assignments: [
            { consumerType: 'clip', consumerId: CLIP_ID, templateId: TEMPLATE_PEER, amount: 0.8 },
            { consumerType: 'clip', consumerId: SOURCE_CLIP_ID, templateId: TEMPLATE_LOCAL, amount: 0.5 },
        ],
    });
}

function createMidiFixture(options: {
    readonly title: string;
    readonly actionType: string;
    readonly build: () => AppAction;
    readonly reason?: string;
    readonly seed?: { readonly clipLocked?: boolean; readonly trackFrozen?: boolean };
}): Slice1DivergedFixture {
    let saved: Snapshot | null = null;
    let seeded: Snapshot | null = null;
    return {
        title: options.title,
        actionType: options.actionType,
        reason: options.reason,
        createDivergedAction: () => {
            saved = captureSnapshot();
            seedMidiWorld(options.seed);
            const action = options.build();
            seeded = captureSnapshot();
            return action;
        },
        verifyRefusalNonEffects: () => {
            if (!seeded) {
                throw new Error(`Expected seeded snapshot for ${options.actionType}`);
            }
            expect(trackStore.value).toEqual(seeded.tracks);
            expect(midiStore.value).toEqual(seeded.midi);
            expect(grooveTemplateStore.value).toEqual(seeded.grooves);
        },
        cleanup: () => {
            if (saved) {
                restoreSnapshot(saved);
            }
            saved = null;
            seeded = null;
        },
    };
}

function buildDivergedExtractGroove(): AppAction {
    midiStore.set({
        ...midiStore.value!,
        notesByClipId: {
            ...midiStore.value!.notesByClipId,
            [CLIP_ID]: structuredClone(SWUNG_NOTES),
        },
    });
    const action: Extract<AppAction, { type: 'extractGroove' }> = {
        type: 'extractGroove',
        payload: { clipId: CLIP_ID, templateId: 'extracted-conflict' },
    };
    const handler = getCommandHandler(action);
    if (!handler?.materializeCommandArguments) {
        throw new Error('Expected extractGroove materializer');
    }
    handler.materializeCommandArguments(action);
    // Edit the clip's notes after pinning so execution diverges.
    midiStore.set({
        ...midiStore.value!,
        notesByClipId: {
            ...midiStore.value!.notesByClipId,
            [CLIP_ID]: SWUNG_NOTES.map((note, index) => (index === 1 ? { ...note, startBeat: 0.36 } : note)),
        },
    });
    return action;
}

export const MIDI_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createMidiFixture({
        title: 'restoreMidiClipNotes refuses when expectedNotes diverges from the live clip',
        actionType: 'restoreMidiClipNotes',
        build: () => ({
            type: 'restoreMidiClipNotes',
            payload: {
                clipId: CLIP_ID,
                notes: [],
                expectedNotes: [structuredClone(BASE_NOTE)],
                notesBucketPresent: true,
                expectedNotesBucketPresent: true,
            },
        }),
    }),
    createMidiFixture({
        title: 'addNotes refuses a locked MIDI clip',
        actionType: 'addNotes',
        build: () => ({
            type: 'addNotes',
            payload: {
                clipId: LOCKED_CLIP_ID,
                notes: [{ id: 'added-1', pitch: 64, startBeat: 1, duration: 0.5, velocity: 90, probability: 1 }],
            },
        }),
    }),
    createMidiFixture({
        title: 'editMidiNotes refuses when expectedNotes diverges from the live clip',
        actionType: 'editMidiNotes',
        build: () => ({
            type: 'editMidiNotes',
            payload: {
                clipId: CLIP_ID,
                operations: [{ type: 'patch', noteId: BASE_NOTE.id, patch: { pitch: 64 } }],
                guard: {
                    trackId: TRACK_ID,
                    expectedNotes: [structuredClone(BASE_NOTE)],
                    expectedNotesBucketPresent: true,
                    editWindow: { startBeat: 0, endBeat: 4 },
                    scope: {
                        allowedNoteIds: [BASE_NOTE.id],
                        protectedNoteIds: [],
                        protectedWindows: [],
                        insertionWindows: [],
                        insertionBudget: 0,
                    },
                },
            },
        }),
    }),
    createMidiFixture({
        title: 'copyMidiArticulations refuses when expectedTargetNotes diverges',
        actionType: 'copyMidiArticulations',
        build: () => ({
            type: 'copyMidiArticulations',
            payload: {
                trackId: TRACK_ID,
                sourceClipId: SOURCE_CLIP_ID,
                targetClipId: CLIP_ID,
                notePairs: [{ sourceNoteId: BASE_NOTE.id, targetNoteId: BASE_NOTE.id }],
                expectedSourceNotes: [structuredClone(BASE_NOTE)],
                expectedTargetNotes: [structuredClone(BASE_NOTE)],
                expectedTrackFrozen: false,
                expectedSourceClipLocked: false,
                expectedTargetClipLocked: false,
            },
        }),
    }),
    createMidiFixture({
        title: 'removeShortMidiOverlaps refuses when expectedNotes diverges',
        actionType: 'removeShortMidiOverlaps',
        build: () => ({
            type: 'removeShortMidiOverlaps',
            payload: {
                clipId: CLIP_ID,
                maximumOverlapMs: 30,
                expectedTempo: 120,
                expectedTrackId: TRACK_ID,
                trackName: 'MIDI',
                expectedTrackFrozen: false,
                clipName: 'Clip',
                expectedClipLocked: false,
                expectedNotes: [structuredClone(BASE_NOTE)],
            },
        }),
    }),
    createMidiFixture({
        title: 'humanizeNotes refuses a locked MIDI clip',
        actionType: 'humanizeNotes',
        build: () => ({ type: 'humanizeNotes', payload: { clipId: LOCKED_CLIP_ID, amount: 0.25, seed: 7 } }),
    }),
    createMidiFixture({
        title: 'invertNotes refuses a locked MIDI clip',
        actionType: 'invertNotes',
        build: () => ({ type: 'invertNotes', payload: { clipId: LOCKED_CLIP_ID } }),
    }),
    createMidiFixture({
        title: 'quantizeNoteLengths refuses a locked MIDI clip',
        actionType: 'quantizeNoteLengths',
        build: () => ({ type: 'quantizeNoteLengths', payload: { clipId: LOCKED_CLIP_ID, gridSize: 0.25 } }),
    }),
    createMidiFixture({
        title: 'quantizeNotes refuses a locked MIDI clip',
        actionType: 'quantizeNotes',
        build: () => ({ type: 'quantizeNotes', payload: { clipId: LOCKED_CLIP_ID, gridSize: 0.25 } }),
    }),
    createMidiFixture({
        title: 'retrogradeNotes refuses a locked MIDI clip',
        actionType: 'retrogradeNotes',
        build: () => ({ type: 'retrogradeNotes', payload: { clipId: LOCKED_CLIP_ID } }),
    }),
    createMidiFixture({
        title: 'scaleAllVelocities refuses a locked MIDI clip',
        actionType: 'scaleAllVelocities',
        build: () => ({ type: 'scaleAllVelocities', payload: { clipId: LOCKED_CLIP_ID, factor: 0.5 } }),
    }),
    createMidiFixture({
        title: 'scaleVelocities refuses a locked MIDI clip',
        actionType: 'scaleVelocities',
        build: () => ({ type: 'scaleVelocities', payload: { clipId: LOCKED_CLIP_ID, curve: 'linear' } }),
    }),
    createMidiFixture({
        title: 'setAllVelocities refuses a locked MIDI clip',
        actionType: 'setAllVelocities',
        build: () => ({ type: 'setAllVelocities', payload: { clipId: LOCKED_CLIP_ID, velocity: 80 } }),
    }),
    createMidiFixture({
        title: 'transposeNotes refuses a locked MIDI clip',
        actionType: 'transposeNotes',
        build: () => ({ type: 'transposeNotes', payload: { clipId: LOCKED_CLIP_ID, semitones: 2 } }),
    }),
    createMidiFixture({
        title: 'extractGroove refuses when clip notes changed after pinning',
        actionType: 'extractGroove',
        reason: 'source-revision-mismatch',
        build: buildDivergedExtractGroove,
    }),
    createMidiFixture({
        title: 'deleteGrooveTemplate refuses when expectedAssignments diverges',
        actionType: 'deleteGrooveTemplate',
        reason: `Groove template "${TEMPLATE_LOCAL}" assignments changed after it was deleted`,
        build: () => ({
            type: 'deleteGrooveTemplate',
            payload: {
                templateId: TEMPLATE_LOCAL,
                expectedTemplate: structuredClone(LOCAL_TEMPLATE),
                expectedAssignments: [],
            },
        }),
    }),
    createMidiFixture({
        title: 'restoreDeletedGrooveTemplate refuses when the deleted ID was recreated with different content',
        actionType: 'restoreDeletedGrooveTemplate',
        reason: `Cannot restore groove template "${TEMPLATE_LOCAL}": identity was recreated with different content`,
        build: () => ({
            type: 'restoreDeletedGrooveTemplate',
            payload: {
                template: { ...structuredClone(LOCAL_TEMPLATE), name: 'Stale Deleted Groove' },
                templateIndex: 1,
                assignments: [],
            },
        }),
    }),
    createMidiFixture({
        title: 'createGrooveTemplate refuses an existing template ID with different content',
        actionType: 'createGrooveTemplate',
        reason: `Groove template identity conflict: ${TEMPLATE_LOCAL}`,
        build: () => ({
            type: 'createGrooveTemplate',
            payload: {
                id: TEMPLATE_LOCAL,
                name: 'Conflicting Groove',
                subdivision: '1/16',
                slots: [{ index: 3, timingOffset: 0.2, dynamicsOffset: 0 }],
                provenance: { type: 'user', sourceId: 'conflict' },
            },
        }),
    }),
    createMidiFixture({
        title: 'restoreGrooveTemplateName refuses when expectedName diverges',
        actionType: 'restoreGrooveTemplateName',
        reason: 'Cannot restore groove template name: current value diverged from the action result',
        build: () => ({
            type: 'restoreGrooveTemplateName',
            payload: { templateId: TEMPLATE_LOCAL, name: 'Original Name', expectedName: 'Stale Name' },
        }),
    }),
    createMidiFixture({
        title: 'renameGrooveTemplate refuses when expectedName diverges',
        actionType: 'renameGrooveTemplate',
        reason: `Cannot rename groove template "${TEMPLATE_LOCAL}": current value diverged from expected name`,
        build: () => ({
            type: 'renameGrooveTemplate',
            payload: { templateId: TEMPLATE_LOCAL, name: 'Next Name', expectedName: 'Stale Name' },
        }),
    }),
    createMidiFixture({
        title: 'restoreGrooveAssignment refuses when expectedAssignment diverges',
        actionType: 'restoreGrooveAssignment',
        reason: `The groove assignment of clip "${CLIP_ID}" changed after the edit this restores`,
        build: () => ({
            type: 'restoreGrooveAssignment',
            payload: {
                consumerType: 'clip',
                consumerId: CLIP_ID,
                assignment: null,
                expectedAssignment: {
                    consumerType: 'clip',
                    consumerId: CLIP_ID,
                    templateId: TEMPLATE_LOCAL,
                    amount: 0.5,
                },
            },
        }),
    }),
    createMidiFixture({
        title: 'assignGrooveTemplate refuses when expectedAssignment diverges',
        actionType: 'assignGrooveTemplate',
        reason: `The groove assignment of clip "${CLIP_ID}" diverged from the expected value`,
        build: () => ({
            type: 'assignGrooveTemplate',
            payload: {
                consumerType: 'clip',
                consumerId: CLIP_ID,
                templateId: TEMPLATE_LOCAL,
                amount: 0.5,
                expectedAssignment: {
                    consumerType: 'clip',
                    consumerId: CLIP_ID,
                    templateId: TEMPLATE_LOCAL,
                    amount: 0.25,
                },
            },
        }),
    }),
    createMidiFixture({
        title: 'applyGroove refuses when expectedAssignment diverges',
        actionType: 'applyGroove',
        reason: `The groove assignment of clip "${CLIP_ID}" diverged from the expected value`,
        build: () => ({
            type: 'applyGroove',
            payload: {
                clipId: CLIP_ID,
                grooveId: TEMPLATE_LOCAL,
                amount: 0.5,
                expectedAssignment: {
                    consumerType: 'clip',
                    consumerId: CLIP_ID,
                    templateId: TEMPLATE_LOCAL,
                    amount: 0.25,
                },
            },
        }),
    }),
    createMidiFixture({
        title: 'appendOverdubControllers refuses a locked clip',
        actionType: 'appendOverdubControllers',
        reason: `Cannot modify overdub controllers: clip "${LOCKED_CLIP_ID}" is locked`,
        build: () => ({
            type: 'appendOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: LOCKED_CLIP_ID,
                        cc: [{ id: 'cc-new', controller: 1, value: 80, beat: 1, channel: 0 }],
                        pitchBend: [],
                    },
                ],
            },
        }),
    }),
    createMidiFixture({
        title: 'removeOverdubControllers refuses a locked clip',
        actionType: 'removeOverdubControllers',
        reason: `Cannot modify overdub controllers: clip "${LOCKED_CLIP_ID}" is locked`,
        build: () => ({
            type: 'removeOverdubControllers',
            payload: {
                clips: [
                    {
                        clipId: LOCKED_CLIP_ID,
                        ccIds: ['cc-lock-1'],
                        pitchBendIds: [],
                        ccListExisted: true,
                        pitchBendListExisted: false,
                    },
                ],
            },
        }),
    }),
];
