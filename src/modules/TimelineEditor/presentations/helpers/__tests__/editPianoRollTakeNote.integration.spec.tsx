import { createElement, useRef } from 'react';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    addClip,
    copyPianoRollNotes,
    createTrack,
    getArrangementHandlers,
    getCopiedPianoRollNotes,
    resolveClipsWithComping,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
    undoStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    frozenMidiTakeRepeats,
    isFrozenMidiTakeSource,
    midiStore,
    projectFrozenMidiTakeWindow,
} from '#/modules/MIDI/stores';
import { getMidiNoteTransformHandlers, projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

import { usePianoRollInteractions } from '../../hooks/usePianoRollInteractions';
import { PianoRollContextMenu } from '../../views/ClipView/PianoRollContextMenu';
import {
    cutPianoRollTakeNotes,
    pastePianoRollTakeNotes,
    transformPianoRollTakeNotes,
} from '../applyPianoRollTakeMenuAction';
import { editPianoRollTakeNote, insertPianoRollTakeNote } from '../editPianoRollTakeNote';
import { ROW_HEIGHT } from '../pianoRollConstants';
import { createPianoRollPointedSignal } from '../pianoRollPointedSignal';
import { movePianoRollTakeRows } from '../pianoRollTakeRowActions';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    playAuditionNote: () => () => undefined,
}));

const original = {
    id: 'original-row',
    pitch: 60,
    startBeat: 5.5,
    duration: 1,
    velocity: 90,
    pressure: 0,
    recordingPassIndex: 1,
};
const sibling = { id: 'sibling-row', pitch: 64, startBeat: 6.5, duration: 1, velocity: 80 };
const expressive = {
    id: 'expressive-row',
    pitch: 67,
    startBeat: 6,
    duration: 1,
    velocity: 91,
    pressure: 10,
    expression: { pressure: [{ offsetBeats: 0.5, value: 90 }] },
    recordingPassIndex: 1,
};
const source = {
    sourceClipId: 'source',
    sourceEntryBeat: 5,
    sourceEndBeat: 9,
    phaseHeadBeat: 0,
    passLengthBeats: 4,
    rows: {
        notes: { present: true as const, value: [original, sibling, expressive] },
        controlChanges: { present: true as const, value: [] },
        pitchBends: { present: true as const, value: [] },
    },
};
const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function rows() {
    return takeLaneStore.value?.lanes[0]?.takes.map((take) => take.midiSource?.rows.notes.value);
}

/** A looping clip restarts a selected region every loop length from its own start, as live does. */
const loopingClip = { id: 'clip', startBeat: 0, endBeat: 12, loopEnabled: true, loopLength: 4 };

function mixedProjection() {
    const lane = takeLaneStore.value?.lanes[0];
    if (!lane) {
        throw new Error('Expected take lane');
    }
    const secondRow = {
        id: 'second-pass-row',
        pitch: 70,
        startBeat: 9.4,
        duration: 1,
        velocity: 84,
        recordingPassIndex: 0,
    };
    const secondSource = {
        ...structuredClone(source),
        sourceClipId: 'second-source',
        sourceEntryBeat: 9,
        sourceEndBeat: 13,
        phaseHeadBeat: 8,
        rows: { ...structuredClone(source.rows), notes: { present: true as const, value: [secondRow] } },
    };
    takeLaneStore.set({
        lanes: [
            {
                ...lane,
                activeCompRegions: [
                    { startBeat: 0, endBeat: 8, takeId: 'selected' },
                    { startBeat: 8, endBeat: 12, takeId: 'second' },
                ],
                takes: [
                    { ...lane.takes[0]!, endBeat: 8 },
                    lane.takes[1]!,
                    {
                        id: 'second',
                        clipId: 'clip',
                        name: 'Second',
                        selected: true,
                        startBeat: 8,
                        endBeat: 12,
                        recordingPassIndex: 0,
                        midiSource: structuredClone(secondSource),
                    },
                    {
                        id: 'second-unselected',
                        clipId: 'other',
                        name: 'Second copy',
                        selected: false,
                        startBeat: 12,
                        endBeat: 16,
                        recordingPassIndex: 0,
                        midiSource: structuredClone(secondSource),
                    },
                ],
            },
        ],
    });
    return projectPianoRollTakeNotes(loopingClip, 'track', takeLaneStore.value);
}

const baseGapRow = { id: 'base-gap-original', pitch: 62, startBeat: 4.5, duration: 0.5, velocity: 87 };

function mixedGapProjection() {
    mixedProjection();
    const lane = takeLaneStore.value?.lanes[0];
    if (!lane) {
        throw new Error('Expected take lane');
    }
    takeLaneStore.set({
        lanes: [
            {
                ...lane,
                activeCompRegions: [
                    { startBeat: 0, endBeat: 4, takeId: 'selected' },
                    { startBeat: 8, endBeat: 12, takeId: 'second' },
                ],
            },
        ],
    });
    setTrackStoreState({ ...defaultTrackState, tracks: [createTrack({ id: 'track', kind: 'midi', name: 'MIDI' })] });
    if (addClip({ id: 'clip', trackId: 'track', startBeat: 0, endBeat: 12, name: 'Clip', type: 'midi' }) === null) {
        throw new Error('Expected MIDI clip');
    }
    midiStore.set({ notesByClipId: { clip: [baseGapRow] }, ccByClipId: {}, pitchBendByClipId: {} });
    registerHandlerMap(getMidiNoteTransformHandlers());
    return projectPianoRollTakeNotes(
        { id: 'clip', startBeat: 0, endBeat: 12 },
        'track',
        takeLaneStore.value,
        midiStore.value?.notesByClipId.clip
    );
}

function renderTakeMenu(
    projection: ReturnType<typeof projectPianoRollTakeNotes>,
    selectedNoteIds: Set<string>,
    beat: number
) {
    render(
        createElement(PianoRollContextMenu, {
            menu: { x: 100, y: 100, beat },
            clipId: 'clip',
            notes: [...projection.baseNotes, ...projection.notes],
            selectedNoteIds,
            takeProjection: projection,
            onClose: () => undefined,
            onSelectAll: () => undefined,
            onClearSelection: () => undefined,
        })
    );
}

function SelectedNoteEditor({
    projection,
    viewId,
    selectedIds,
    stepInput = false,
}: {
    projection: ReturnType<typeof projectPianoRollTakeNotes>;
    viewId?: string;
    selectedIds?: Set<string>;
    stepInput?: boolean;
}) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const handlers = usePianoRollInteractions({
        canvasRef,
        scrollRef: { current: null },
        pointed: createPianoRollPointedSignal(),
        clipId: 'clip',
        trackId: 'track',
        notes: [...projection.baseNotes, ...projection.notes],
        takeProjections: new Map([['clip', projection]]),
        beatWidth: 40,
        rowHeight: ROW_HEIGHT,
        gridSnap: 0.5,
        scaleType: 'chromatic',
        scaleRoot: 0,
        isFolded: false,
        stepInput,
        stepBeat: 3,
        setStepBeat: () => undefined,
        chordMode: false,
        chordType: 'major',
        paintMode: false,
        lassoMode: false,
        selectedNoteIds: selectedIds ?? (viewId ? new Set([viewId]) : new Set()),
        setSelectedNoteIds: () => undefined,
        setZoom: () => undefined,
        draw: () => undefined,
        constrainToScale: false,
        notePreviewEnabled: false,
        drawPreviewRef: { current: null },
        rubberBandRef: { current: null },
        lassoPathRef: { current: null },
        dragPreviewRef: { current: null },
    });
    return (
        <canvas
            aria-label="selected-note-editor"
            ref={canvasRef}
            onKeyDown={handlers.handleKeyDown}
            onMouseDown={handlers.handleMouseDown}
            onMouseMove={handlers.handleMouseMove}
            onMouseUp={handlers.handleMouseUp}
        />
    );
}

describe('selected piano roll Command callbacks', () => {
    beforeEach(() => {
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('selected piano roll edit');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        setNotificationEventBus(
            createEventBus<{
                'ui.notify': NotifyPayload;
                'ui.confirm': ConfirmPayload;
                'ui.prompt': PromptPayload;
            }>()
        );
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane',
                    trackId: 'track',
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
                    takes: [
                        {
                            id: 'selected',
                            clipId: 'clip',
                            name: 'Selected',
                            selected: true,
                            startBeat: 0,
                            endBeat: 4,
                            recordingPassIndex: 1,
                            midiSource: structuredClone(source),
                        },
                        {
                            id: 'unselected',
                            clipId: 'other',
                            name: 'Unselected',
                            selected: false,
                            startBeat: 4,
                            endBeat: 8,
                            recordingPassIndex: 1,
                            midiSource: { ...structuredClone(source), phaseHeadBeat: 4 },
                        },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        Container.clear();
        takeLaneStore.set({ lanes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('cuts and pastes a cropped selected bend note through its original row and Undo', async () => {
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: [{ startBeat: 1, endBeat: 4, takeId: 'selected' }],
                    takes: lane.takes.map((take) => {
                        const midiSource = take.midiSource;
                        if (!midiSource) {
                            return take;
                        }
                        return {
                            ...take,
                            midiSource: {
                                ...midiSource,
                                rows: {
                                    ...midiSource.rows,
                                    notes: {
                                        present: true,
                                        value: midiSource.rows.notes.value.map((note) =>
                                            note.id === original.id ? { ...note, pitchBend: 1000 } : note
                                        ),
                                    },
                                },
                            },
                        };
                    }),
                },
            ],
        });
        flushAutomergeStorageWrites();
        const placement = { id: 'clip', startBeat: 0, endBeat: 4 };
        const projection = projectPianoRollTakeNotes(placement, 'track', takeLaneStore.value);
        const selected = projection.notes.find(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === original.id
        );
        if (!selected) {
            throw new Error('Expected cropped selected note');
        }

        expect(await cutPianoRollTakeNotes(projection, 'clip', new Set([selected.id]))).toBe(true);
        expect(rows()?.every((takeRows) => !takeRows?.some((note) => note.id === original.id))).toBe(true);
        expect(getCopiedPianoRollNotes()).toEqual([selected]);
        await undo();
        expect(rows()?.every((takeRows) => takeRows?.some((note) => note.id === original.id))).toBe(true);
        await redo();
        expect(rows()?.every((takeRows) => !takeRows?.some((note) => note.id === original.id))).toBe(true);

        const afterCut = projectPianoRollTakeNotes(placement, 'track', takeLaneStore.value);
        expect(await pastePianoRollTakeNotes(afterCut, 'clip', 1.5)).toBe(true);
        expect(rows()?.[0]?.some((note) => note.pitchBend === 1000 && note.id !== original.id)).toBe(true);
        await undo();
        expect(rows()?.[0]?.some((note) => note.pitchBend === 1000 && note.id !== original.id)).toBe(false);
    });

    it('edits the original property and inserts in the selected pass with Undo and Redo', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        const view = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        if (!view) {
            throw new Error('Expected selected note occurrence');
        }
        await editPianoRollTakeNote(projection, view.id, { pressure: 45 });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.pressure)).toEqual([
            45, 45,
        ]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.pressure)).toEqual([0, 0]);
        await redo();
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.pressure)).toEqual([
            45, 45,
        ]);

        const addedId = await insertPianoRollTakeNote(projection, 1.5, {
            pitch: 67,
            duration: 0.5,
            velocity: 100,
            probability: 73,
            pressure: 31,
            expression: { pressure: [{ offsetBeats: 0.25, value: 90 }] },
            recordingPassIndex: 0,
        });
        expect(addedId).not.toBeNull();
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === addedId))).toEqual([
            expect.objectContaining({
                recordingPassIndex: 1,
                probability: 73,
                pressure: 31,
                expression: { pressure: [{ offsetBeats: 0.25, value: 90 }] },
            }),
            expect.objectContaining({
                recordingPassIndex: 1,
                probability: 73,
                pressure: 31,
                expression: { pressure: [{ offsetBeats: 0.25, value: 90 }] },
            }),
        ]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.some((note) => note.id === addedId))).toEqual([false, false]);
    });

    it('re-cuts expressive source notes at their performed beats on either resize edge', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        const view = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === expressive.id);
        if (!view) {
            throw new Error('Expected expressive selected note');
        }

        await editPianoRollTakeNote(projection, view.id, { duration: 0.25 });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id))).toEqual([
            expect.objectContaining({ duration: 0.25, pressure: 10, recordingPassIndex: 1 }),
            expect.objectContaining({ duration: 0.25, pressure: 10, recordingPassIndex: 1 }),
        ]);
        expect(
            rows()?.every((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.expression === undefined)
        ).toBe(true);
        expect(await undo()).toEqual({ headConsumed: true });

        await editPianoRollTakeNote(projection, view.id, {
            startBeat: view.startBeat + 0.5,
            duration: 0.5,
        });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id))).toEqual([
            expect.objectContaining({ startBeat: 6.5, duration: 0.5, pressure: 90, recordingPassIndex: 1 }),
            expect.objectContaining({ startBeat: 6.5, duration: 0.5, pressure: 90, recordingPassIndex: 1 }),
        ]);
        expect(
            rows()?.every((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.expression === undefined)
        ).toBe(true);
        expect(await undo()).toEqual({ headConsumed: true });
        await redo();
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.pressure)).toEqual([
            90, 90,
        ]);
    });

    it('routes a selected keyboard nudge through Command and keeps both frozen copies undoable', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        const view = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        if (!view) {
            throw new Error('Expected selected note occurrence');
        }
        render(createElement(SelectedNoteEditor, { projection, viewId: view.id }));
        fireEvent.keyDown(screen.getByLabelText('selected-note-editor'), { key: 'ArrowRight' });
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([
                6, 6,
            ])
        );
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === sibling.id)?.velocity)).toEqual([80, 80]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([
            5.5, 5.5,
        ]);
        await redo();
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([6, 6]);
    });

    it('moves a whole expressive note without changing its performed curve or onset pass', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        const view = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === expressive.id);
        if (!view) {
            throw new Error('Expected expressive selected note occurrence');
        }
        render(createElement(SelectedNoteEditor, { projection, viewId: view.id }));
        fireEvent.keyDown(screen.getByLabelText('selected-note-editor'), { key: 'ArrowRight' });
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.startBeat)).toEqual([
                6.5, 6.5,
            ])
        );
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id))).toEqual([
            { ...expressive, startBeat: 6.5 },
            { ...expressive, startBeat: 6.5 },
        ]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id))).toEqual([
            expressive,
            expressive,
        ]);
    });

    it('routes both resize edges through Command with the original expression and pass owner', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        const view = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === expressive.id);
        if (!view) {
            throw new Error('Expected expressive selected note occurrence');
        }
        render(createElement(SelectedNoteEditor, { projection, viewId: view.id }));
        const canvas = screen.getByLabelText('selected-note-editor');
        const y = 18 + (127 - expressive.pitch) * 16 + 8;

        fireEvent.mouseDown(canvas, { clientX: 76, clientY: y });
        fireEvent.mouseMove(canvas, { clientX: 56, clientY: y });
        fireEvent.mouseUp(canvas, { clientX: 56, clientY: y });
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.duration)).toEqual([
                0.5, 0.5,
            ])
        );
        expect(
            rows()?.every((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.expression === undefined)
        ).toBe(true);
        expect(await undo()).toEqual({ headConsumed: true });

        fireEvent.mouseDown(canvas, { clientX: 44, clientY: y });
        fireEvent.mouseMove(canvas, { clientX: 64, clientY: y });
        fireEvent.mouseUp(canvas, { clientX: 64, clientY: y });
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.startBeat)).toEqual([
                6.5, 6.5,
            ])
        );
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.pressure)).toEqual([
            90, 90,
        ]);
        expect(await undo()).toEqual({ headConsumed: true });
        await redo();
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === expressive.id)?.startBeat)).toEqual([
            6.5, 6.5,
        ]);
    });

    it('deletes a selected occurrence and restores the same original row on Undo', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        const view = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        if (!view) {
            throw new Error('Expected selected note occurrence');
        }
        render(createElement(SelectedNoteEditor, { projection, viewId: view.id }));
        fireEvent.keyDown(screen.getByLabelText('selected-note-editor'), { key: 'Delete' });
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.some((note) => note.id === original.id))).toEqual([false, false])
        );
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === sibling.id)?.velocity)).toEqual([80, 80]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id))).toEqual([
            original,
            original,
        ]);
    });

    it('step-inserts into the selected pass through the editor callback and undoes both copies', async () => {
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        render(createElement(SelectedNoteEditor, { projection, stepInput: true }));
        const y = 18 + (127 - 70) * 16 + 8;
        fireEvent.mouseDown(screen.getByLabelText('selected-note-editor'), { clientX: 120, clientY: y });
        await waitFor(() => expect(rows()?.map((takeRows) => takeRows?.length)).toEqual([4, 4]));
        const inserted = rows()?.[0]?.find((note) => note.pitch === 70);
        expect(inserted).toEqual(expect.objectContaining({ startBeat: 8, recordingPassIndex: 1 }));
        expect(rows()?.[1]?.find((note) => note.id === inserted?.id)).toEqual(inserted);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.length)).toEqual([3, 3]);
    });

    it('undoes one drag of repeated aliases and another selected source together', async () => {
        const projection = mixedProjection();
        const aliases = projection.notes.filter(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === original.id
        );
        const second = projection.notes.find(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === 'second-pass-row'
        );
        expect(aliases).toHaveLength(2);
        if (!aliases[0] || !second) {
            throw new Error('Expected selected owners');
        }
        render(
            createElement(SelectedNoteEditor, {
                projection,
                selectedIds: new Set([...aliases.map((note) => note.id), second.id]),
            })
        );
        const canvas = screen.getByLabelText('selected-note-editor');
        const x = aliases[0].startBeat * 40 + 20;
        const y = 18 + (127 - aliases[0].pitch) * 16 + 8;
        fireEvent.mouseDown(canvas, { clientX: x, clientY: y });
        fireEvent.mouseMove(canvas, { clientX: x + 20, clientY: y });
        fireEvent.mouseUp(canvas, { clientX: x + 20, clientY: y });
        await waitFor(() => {
            expect(rows()?.[0]?.find((note) => note.id === original.id)?.startBeat).toBe(6);
            expect(rows()?.[2]?.find((note) => note.id === 'second-pass-row')?.startBeat).toBeCloseTo(9.9);
        });
        expect(getCrdtDoc<{ takeLanes: typeof takeLaneStore.value }>('root')?.takeLanes).toEqual(takeLaneStore.value);
        const movedProjection = projectPianoRollTakeNotes(loopingClip, 'track', takeLaneStore.value);
        expect(
            movedProjection.notes
                .filter((note) => movedProjection.ownersByViewId.get(note.id)?.row.id === original.id)
                .map((note) => note.startBeat)
        ).toEqual(aliases.map((note) => note.startBeat + 0.5));
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(rows()?.[2]?.find((note) => note.id === 'second-pass-row')?.startBeat).toBe(9.4);
        expect(rows()?.[3]?.find((note) => note.id === 'second-pass-row')?.startBeat).toBe(9.4);
        expect(getCrdtDoc<{ takeLanes: typeof takeLaneStore.value }>('root')?.takeLanes).toEqual(takeLaneStore.value);
        expect(rows()?.[1]?.find((note) => note.id === original.id)).toEqual(original);
        await redo();
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual({ ...original, startBeat: 6 });
        expect(rows()?.[1]?.find((note) => note.id === original.id)).toEqual({ ...original, startBeat: 6 });
        expect(rows()?.[2]?.find((note) => note.id === 'second-pass-row')?.startBeat).toBeCloseTo(9.9);
        expect(rows()?.[3]?.find((note) => note.id === 'second-pass-row')?.startBeat).toBeCloseTo(9.9);
        expect(rows()?.[0]?.find((note) => note.id === expressive.id)).toEqual(expressive);
        expect(getCrdtDoc<{ takeLanes: typeof takeLaneStore.value }>('root')?.takeLanes).toEqual(takeLaneStore.value);
    });

    it('undoes a drag of frozen and base gap owners together', async () => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        const base = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!frozen || !base) {
            throw new Error('Expected frozen and base notes');
        }
        render(createElement(SelectedNoteEditor, { projection, selectedIds: new Set([frozen.id, base.id]) }));
        const canvas = screen.getByLabelText('selected-note-editor');
        const x = frozen.startBeat * 40 + 20;
        const y = 18 + (127 - frozen.pitch) * 16 + 8;
        fireEvent.mouseDown(canvas, { clientX: x, clientY: y });
        fireEvent.mouseMove(canvas, { clientX: x + 20, clientY: y });
        fireEvent.mouseUp(canvas, { clientX: x + 20, clientY: y });
        await waitFor(() => {
            expect(rows()?.[0]?.find((note) => note.id === original.id)?.startBeat).toBe(6);
            expect(midiStore.value?.notesByClipId.clip?.[0]?.startBeat).toBe(5);
        });
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(midiStore.value?.notesByClipId.clip?.[0]).toEqual(baseGapRow);
        await redo();
        expect(rows()?.[0]?.find((note) => note.id === original.id)?.startBeat).toBe(6);
        expect(midiStore.value?.notesByClipId.clip?.[0]?.startBeat).toBe(5);
    });

    it('refuses a grouped move when a selected base owner changed', async () => {
        const projection = mixedGapProjection();
        const frozen = [...projection.ownersByViewId.values()].find((owner) => owner.row.id === original.id);
        const base = [...projection.baseOwnersByViewId.values()].find((owner) => owner.row.id === baseGapRow.id);
        if (!frozen || !base) {
            throw new Error('Expected frozen and base owners');
        }
        const peer = { ...baseGapRow, velocity: 20 };
        midiStore.set({ ...midiStore.value!, notesByClipId: { clip: [peer] } });
        const before = structuredClone(takeLaneStore.value);
        const historyLength = undoStore.value?.past.length;
        expect(
            await movePianoRollTakeRows([
                {
                    clipId: 'clip',
                    id: frozen.row.id,
                    beat: 0,
                    displayBeat: frozen.displayedStartBeat + 0.5,
                    pitch: frozen.row.pitch,
                    owner: frozen,
                    row: undefined,
                },
                {
                    clipId: 'clip',
                    id: base.row.id,
                    beat: base.row.startBeat + 0.5,
                    displayBeat: 0,
                    pitch: base.row.pitch,
                    owner: undefined,
                    row: base.row,
                },
            ])
        ).toBe(false);
        expect(takeLaneStore.value).toEqual(before);
        expect(midiStore.value?.notesByClipId.clip).toEqual([peer]);
        expect(undoStore.value?.past.length).toBe(historyLength);
    });

    it('quantizes repeated aliases on their captured pass grid through one grouped menu edit', async () => {
        const projection = mixedProjection();
        const repeated = projection.notes.filter(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === original.id
        );
        const second = projection.notes.find(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === 'second-pass-row'
        );
        expect(repeated).toHaveLength(2);
        if (!second) {
            throw new Error('Expected second selected pass');
        }
        renderTakeMenu(projection, new Set([...repeated.map((note) => note.id), second.id]), 2.4);
        fireEvent.click(screen.getAllByText('1/4')[0]!);
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([
                6,
                6,
                undefined,
                undefined,
            ])
        );
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === 'second-pass-row')?.startBeat)).toEqual([
            undefined,
            undefined,
            9,
            9,
        ]);
        const replayed = projectPianoRollTakeNotes(loopingClip, 'track', takeLaneStore.value);
        expect(
            replayed.notes
                .filter((note) => replayed.ownersByViewId.get(note.id)?.row.id === original.id)
                .map((note) => note.startBeat)
        ).toEqual([1, 5]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([
            5.5,
            5.5,
            undefined,
            undefined,
        ]);
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === 'second-pass-row')?.startBeat)).toEqual([
            undefined,
            undefined,
            9.4,
            9.4,
        ]);
    });

    it('quantizes a 3.7-beat repeated source once relative to its captured pass origin', async () => {
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        const irregularSource = {
            ...structuredClone(source),
            sourceEndBeat: 8.7,
            phaseHeadBeat: 1.9,
            passLengthBeats: 3.7,
        };
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: [{ startBeat: 1.9, endBeat: 9.3, takeId: 'selected' }],
                    takes: lane.takes.map((take) => ({ ...take, midiSource: structuredClone(irregularSource) })),
                },
            ],
        });
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 10, loopEnabled: true, loopLength: 3.7 },
            'track',
            takeLaneStore.value
        );
        const aliases = projection.notes.filter(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === original.id
        );
        expect(aliases).toHaveLength(2);
        expect(aliases[0]?.startBeat).toBeCloseTo(2.4);
        expect(aliases[1]?.startBeat).toBeCloseTo(6.1);
        renderTakeMenu(projection, new Set(aliases.map((note) => note.id)), 2.4);
        fireEvent.click(screen.getAllByText('1/4')[0]!);
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([
                6, 6,
            ])
        );
        const replayed = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 10, loopEnabled: true, loopLength: 3.7 },
            'track',
            takeLaneStore.value
        );
        const moved = replayed.notes.filter((note) => replayed.ownersByViewId.get(note.id)?.row.id === original.id);
        expect(moved[0]?.startBeat).toBeCloseTo(2.9);
        expect(moved[1]?.startBeat).toBeCloseTo(6.6);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.startBeat)).toEqual([
            5.5, 5.5,
        ]);
    });

    it('transposes selected rows from two passes once each and preserves their pass identity', async () => {
        const projection = mixedProjection();
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);
        fireEvent.click(screen.getByText('+1'));
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.pitch)).toEqual([
                61,
                61,
                undefined,
                undefined,
            ])
        );
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === 'second-pass-row')?.pitch)).toEqual([
            undefined,
            undefined,
            71,
            71,
        ]);
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === sibling.id))).toEqual([
            { ...sibling, pitch: 65 },
            { ...sibling, pitch: 65 },
            undefined,
            undefined,
        ]);
        expect(
            rows()?.map((takeRows) => takeRows?.find((note) => note.id === 'second-pass-row')?.recordingPassIndex)
        ).toEqual([undefined, undefined, 0, 0]);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.find((note) => note.id === original.id)?.pitch)).toEqual([
            60,
            60,
            undefined,
            undefined,
        ]);
    });

    it('copies, cuts, pastes and duplicates selected pass rows through their original owners', async () => {
        const projection = mixedProjection();
        const repeated = projection.notes.filter(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === original.id
        );
        const second = projection.notes.find(
            (note) => projection.ownersByViewId.get(note.id)?.row.id === 'second-pass-row'
        );
        if (!second) {
            throw new Error('Expected second selected pass');
        }
        const selected = new Set([...repeated.map((note) => note.id), second.id]);
        renderTakeMenu(projection, selected, 1);
        fireEvent.click(screen.getByText('Copy'));
        await waitFor(() => expect(getCopiedPianoRollNotes().map((note) => note.startBeat)).toEqual([0.5, 8.4]));
        copyPianoRollNotes([{ id: 'previous-copy', pitch: 48, startBeat: 0, duration: 1, velocity: 80 }]);
        fireEvent.click(screen.getByText('Cut'));
        await waitFor(() =>
            expect(rows()?.map((takeRows) => takeRows?.some((note) => note.id === original.id))).toEqual([
                false,
                false,
                false,
                false,
            ])
        );
        expect(rows()?.map((takeRows) => takeRows?.some((note) => note.id === 'second-pass-row'))).toEqual([
            false,
            false,
            false,
            false,
        ]);
        await waitFor(() => expect(getCopiedPianoRollNotes().map((note) => note.startBeat)).toEqual([0.5, 8.4]));
        expect(await undo()).toEqual({ headConsumed: true });
        await redo();
        expect(rows()?.map((takeRows) => takeRows?.some((note) => note.id === original.id))).toEqual([
            false,
            false,
            false,
            false,
        ]);
        expect(await undo()).toEqual({ headConsumed: true });

        fireEvent.click(screen.getByText('Paste'));
        await waitFor(() => expect(rows()?.map((takeRows) => takeRows?.length)).toEqual([4, 4, 2, 2]));
        const pastedFirst = rows()?.[0]?.find(
            (note) => note.id !== original.id && note.id !== sibling.id && note.id !== expressive.id
        );
        const pastedSecond = rows()?.[2]?.find((note) => note.id !== 'second-pass-row');
        expect(pastedFirst).toEqual(expect.objectContaining({ startBeat: 6, recordingPassIndex: 1 }));
        expect(pastedSecond).toEqual(expect.objectContaining({ recordingPassIndex: 0 }));
        expect(pastedSecond?.startBeat).toBeCloseTo(9.9);
        expect(rows()?.[1]?.find((note) => note.id === pastedFirst?.id)).toEqual(pastedFirst);
        expect(rows()?.[3]?.find((note) => note.id === pastedSecond?.id)).toEqual(pastedSecond);
        expect(await undo()).toEqual({ headConsumed: true });
        await redo();
        expect(rows()?.map((takeRows) => takeRows?.length)).toEqual([4, 4, 2, 2]);
        expect(await undo()).toEqual({ headConsumed: true });

        cleanup();
        renderTakeMenu(projection, new Set(repeated.map((note) => note.id)), 0.5);
        fireEvent.click(screen.getByText('Duplicate'));
        await waitFor(() => expect(rows()?.map((takeRows) => takeRows?.length)).toEqual([4, 4, 1, 1]));
        const duplicate = rows()?.[0]?.find(
            (note) => note.id !== original.id && note.id !== sibling.id && note.id !== expressive.id
        );
        expect(duplicate).toEqual(expect.objectContaining({ startBeat: 6.5, recordingPassIndex: 1 }));
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.map((takeRows) => takeRows?.length)).toEqual([3, 3, 1, 1]);
    });

    it.each([
        { label: '+1', frozenPitch: 61, basePitch: 63, frozenBeat: 5.5, baseBeat: 4.5 },
        { label: '1/4', frozenPitch: 60, basePitch: 62, frozenBeat: 6, baseBeat: 5 },
    ])('edits mixed original owners atomically through $label and one Undo', async (caseData) => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        const base = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!frozen || !base) {
            throw new Error('Expected mixed frozen and base note occurrences');
        }
        renderTakeMenu(projection, new Set([frozen.id, base.id]), 4.5);
        fireEvent.click(screen.getAllByText(caseData.label)[0]!);
        await waitFor(() =>
            expect(midiStore.value?.notesByClipId.clip?.[0]).toEqual(
                expect.objectContaining({ pitch: caseData.basePitch, startBeat: caseData.baseBeat })
            )
        );
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(
            expect.objectContaining({
                pitch: caseData.frozenPitch,
                startBeat: caseData.frozenBeat,
                recordingPassIndex: 1,
            })
        );
        expect(midiStore.value?.notesByClipId.clip?.[0]).toEqual(
            expect.objectContaining({ pitch: caseData.basePitch, startBeat: caseData.baseBeat })
        );
        expect(await undo()).toEqual({ headConsumed: true });
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(midiStore.value?.notesByClipId.clip?.[0]).toEqual(baseGapRow);
        await redo();
        expect(rows()?.[0]?.find((note) => note.id === original.id)?.startBeat).toBe(caseData.frozenBeat);
        expect(midiStore.value?.notesByClipId.clip?.[0]?.startBeat).toBe(caseData.baseBeat);
    });

    it('duplicates frozen and base selections across owner boundaries in one Command', async () => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        const base = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!frozen || !base) {
            throw new Error('Expected mixed frozen and base note occurrences');
        }
        renderTakeMenu(projection, new Set([frozen.id, base.id]), 4.5);
        fireEvent.click(screen.getByText('Duplicate'));
        await waitFor(() => expect(midiStore.value?.notesByClipId.clip).toHaveLength(2));
        expect(midiStore.value?.notesByClipId.clip?.find((note) => note.id !== baseGapRow.id)).toEqual(
            expect.objectContaining({ startBeat: 5, pitch: original.pitch })
        );
        expect(rows()?.[2]?.find((note) => note.id !== 'second-pass-row')).toEqual(
            expect.objectContaining({ startBeat: 10, pitch: baseGapRow.pitch, recordingPassIndex: 0 })
        );
        expect(await undo()).toEqual({ headConsumed: true });
        expect(midiStore.value?.notesByClipId.clip).toEqual([baseGapRow]);
        expect(rows()?.[2]).toHaveLength(1);
    });

    it('refuses a late base peer conflict before changing the frozen owner or history', async () => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        const base = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!frozen || !base) {
            throw new Error('Expected mixed frozen and base note occurrences');
        }
        const historyLength = undoStore.value?.past.length;
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { ...midiStore.value!.notesByClipId, clip: [{ ...baseGapRow, pitch: 70 }] },
        });
        expect(
            await transformPianoRollTakeNotes(
                projection,
                'clip',
                new Set([frozen.id, base.id]),
                { kind: 'transpose', semitones: 1 },
                'Transpose mixed notes'
            )
        ).toBe(false);
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(midiStore.value?.notesByClipId.clip).toEqual([{ ...baseGapRow, pitch: 70 }]);
        expect(undoStore.value?.past.length).toBe(historyLength);
    });

    it('refuses an unknown selected owner before editing a valid selected row', async () => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        if (!frozen) {
            throw new Error('Expected selected frozen occurrence');
        }
        const historyLength = undoStore.value?.past.length;
        expect(
            await transformPianoRollTakeNotes(
                projection,
                'clip',
                new Set([frozen.id, 'stale-selected-view']),
                { kind: 'transpose', semitones: 1 },
                'Transpose mixed notes'
            )
        ).toBe(false);
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(undoStore.value?.past.length).toBe(historyLength);
    });

    it('keeps the prior clipboard and both owners when a peer changes a selected base row before Cut', async () => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        const base = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!frozen || !base) {
            throw new Error('Expected mixed frozen and base note occurrences');
        }
        const previous = { id: 'previous-copy', pitch: 48, startBeat: 0, duration: 1, velocity: 80 };
        copyPianoRollNotes([previous]);
        const historyLength = undoStore.value?.past.length;
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: { ...midiStore.value!.notesByClipId, clip: [{ ...baseGapRow, pitch: 70 }] },
        });
        expect(await cutPianoRollTakeNotes(projection, 'clip', new Set([frozen.id, base.id]))).toBe(false);
        expect(getCopiedPianoRollNotes()).toEqual([previous]);
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(midiStore.value?.notesByClipId.clip).toEqual([{ ...baseGapRow, pitch: 70 }]);
        expect(undoStore.value?.past.length).toBe(historyLength);
    });

    it('does not delete when a selected copy cannot be validated or one owner is absent', async () => {
        const projection = mixedGapProjection();
        const frozen = projection.notes.find((note) => projection.ownersByViewId.get(note.id)?.row.id === original.id);
        const base = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!frozen || !base) {
            throw new Error('Expected mixed frozen and base note occurrences');
        }
        const previous = { id: 'previous-copy', pitch: 48, startBeat: 0, duration: 1, velocity: 80 };
        copyPianoRollNotes([previous]);
        const historyLength = undoStore.value?.past.length;
        const malformed = {
            ...projection,
            notes: projection.notes.map((note) => (note.id === frozen.id ? { ...note, velocity: Number.NaN } : note)),
        };
        expect(await cutPianoRollTakeNotes(malformed, 'clip', new Set([frozen.id, base.id]))).toBe(false);
        expect(await cutPianoRollTakeNotes(projection, 'clip', new Set([frozen.id, 'missing-view']))).toBe(false);
        expect(getCopiedPianoRollNotes()).toEqual([previous]);
        expect(rows()?.[0]?.find((note) => note.id === original.id)).toEqual(original);
        expect(midiStore.value?.notesByClipId.clip).toEqual([baseGapRow]);
        expect(undoStore.value?.past.length).toBe(historyLength);
    });

    function chordRows(ids: readonly string[], pitches: readonly number[], startBeat: number) {
        return ids.map((id, index) => ({ id, pitch: pitches[index] ?? 60, startBeat, duration: 0.5, velocity: 80 }));
    }

    function setSourceNotes(sourceClipId: string, notes: ReturnType<typeof chordRows>): void {
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    takes: lane.takes.map((take) => {
                        if (take.midiSource?.sourceClipId !== sourceClipId) {
                            return take;
                        }
                        const rows = { ...take.midiSource.rows, notes: { present: true as const, value: notes } };
                        return { ...take, midiSource: { ...take.midiSource, rows } };
                    }),
                },
            ],
        });
        flushAutomergeStorageWrites();
    }

    function takeStarts(takeIndex: number): number[] {
        return (rows()?.[takeIndex] ?? []).map((note) => note.startBeat);
    }

    async function expectTakeStarts(takeIndex: number, expected: readonly number[]): Promise<void> {
        await waitFor(() => {
            const actual = takeStarts(takeIndex);
            expect(actual).toHaveLength(expected.length);
            for (const [index, beat] of expected.entries()) {
                expect(actual[index]).toBeCloseTo(beat, 9);
            }
        });
    }

    it('strums chords of two takes with equal row ids separately', async () => {
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'selected' },
                        { startBeat: 4, endBeat: 8, takeId: 'unselected' },
                    ],
                    takes: lane.takes.map((take) => {
                        const sourceClipId = take.id === 'selected' ? 'source' : 'other-source';
                        const midiSource = take.midiSource && { ...take.midiSource, sourceClipId };
                        return { ...take, clipId: 'clip', recordingPassIndex: undefined, midiSource };
                    }),
                },
            ],
        });
        setSourceNotes('source', chordRows(['x', 'y'], [60, 67], 6));
        setSourceNotes('other-source', chordRows(['x', 'y'], [62, 69], 6));
        const before = structuredClone(rows());
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 8 },
            'track',
            takeLaneStore.value
        );
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [6, 6.04]);
        await expectTakeStarts(1, [6, 6.04]);
        const after = structuredClone(rows());
        await undo();
        expect(rows()).toEqual(before);
        await redo();
        expect(rows()).toEqual(after);
    });

    function selectRegions(activeCompRegions: { startBeat: number; endBeat: number; takeId: string }[]): void {
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        takeLaneStore.set({ lanes: [{ ...lane, activeCompRegions }] });
    }

    it.each([
        ['every view', () => true],
        ['only the wrapped tails', (startBeat: number) => startBeat % 4 < 1],
    ])('strums a chord that wraps the loop seam at its onset, selecting %s', async (_name, isSelected) => {
        selectRegions([{ startBeat: 0, endBeat: 12, takeId: 'selected' }]);
        setSourceNotes('source', chordRows(['x', 'y'], [60, 67], 8.98));
        const before = structuredClone(rows());
        const projection = projectPianoRollTakeNotes(loopingClip, 'track', takeLaneStore.value);
        const selected = projection.notes.filter((note) => isSelected(note.startBeat));
        renderTakeMenu(projection, new Set(selected.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [8.98, 8.99]);
        const after = structuredClone(rows());
        await undo();
        expect(rows()).toEqual(before);
        await redo();
        expect(rows()).toEqual(after);
    });

    it('leaves a note held into a take region and keeps the first chord on its onset', async () => {
        selectRegions([{ startBeat: 0, endBeat: 4, takeId: 'selected' }]);
        const held = { id: 'held', pitch: 48, startBeat: 4, duration: 2, velocity: 80 };
        setSourceNotes('source', [held, ...chordRows(['x', 'y'], [60, 67], 5)]);
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [4, 5, 5.04]);
        expect(takeStarts(0).slice(0, 2)).toEqual([4, 5]);
    });

    it('keeps every take note sounding when the last repeat is cut just after the chord', async () => {
        const shortLastRepeat = { ...loopingClip, endBeat: 9 };
        selectRegions([{ startBeat: 0, endBeat: 9, takeId: 'selected' }]);
        setSourceNotes('source', chordRows(['x', 'y'], [60, 67], 5.98));
        const soundingRowIds = () => {
            const played = projectPianoRollTakeNotes(shortLastRepeat, 'track', takeLaneStore.value);
            return played.notes.map((note) => played.ownersByViewId.get(note.id)?.row.id).toSorted();
        };
        const before = soundingRowIds();
        const projection = projectPianoRollTakeNotes(shortLastRepeat, 'track', takeLaneStore.value);
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [5.98, 5.99]);
        expect(before.filter((id) => id === 'y')).toHaveLength(3);
        expect(soundingRowIds()).toEqual(before);
    });

    it('keeps a loosely played take chord before the end of its region', async () => {
        const loose = chordRows(['x', 'y'], [60, 67], 8.96).map((note, index) => ({
            ...note,
            startBeat: index === 0 ? 8.96 : 8.99,
        }));
        setSourceNotes('source', loose);
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4 },
            'track',
            takeLaneStore.value
        );
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [8.96, 8.995]);
        expect(takeStarts(0)[0]).toBe(8.96);
    });

    /**
     * The source that Delete Time over [2,4) of a looped clip [0,8] at content offset 3, then a trim back to
     * [0,4] and a comp over it, leaves: reading starts at beat 3, so earlier rows are folded in by one loop.
     */
    function projectTrimmedLoopTake(readEndBeat: number, notes: ReturnType<typeof chordRows>) {
        const lane = takeLaneStore.value?.lanes[0];
        const take = lane?.takes.find((candidate) => candidate.id === 'selected');
        if (!lane || !take?.midiSource) {
            throw new Error('Expected selected MIDI take');
        }
        const midiSource = {
            ...take.midiSource,
            sourceEntryBeat: 3,
            sourceEndBeat: 7,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat,
            occurrenceOriginDepthBeats: 0,
            rows: { ...take.midiSource.rows, notes: { present: true as const, value: notes } },
        };
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
                    takes: [
                        {
                            ...take,
                            clipId: 'clip',
                            startBeat: 0,
                            endBeat: 4,
                            recordingPassIndex: undefined,
                            midiSource,
                        },
                    ],
                },
            ],
        });
        flushAutomergeStorageWrites();
        return projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4, midiOffsetBeats: 3 },
            'track',
            takeLaneStore.value
        );
    }

    it.each([
        ['both rows folded in from before the read', 5, 2, [2, 2.04]],
        ['one row folded in and one read in place', 6.5, 6, [2, 6.04]],
    ])('strums a trimmed take chord forward with %s', async (_name, readEndBeat, highStartBeat, expected) => {
        const [low, high] = chordRows(['x', 'y'], [60, 64], 2);
        const projection = projectTrimmedLoopTake(readEndBeat, [low!, { ...high!, startBeat: highStartBeat }]);
        expect(projection.notes.map((note) => note.startBeat)).toEqual([6, 6]);
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, expected);
        expect(takeStarts(0)[0]).toBe(2);
    });

    it('keeps a trimmed take chord before the end of its read when the repeat ends later', async () => {
        const projection = projectTrimmedLoopTake(5, chordRows(['x', 'y'], [60, 64], 4.98));
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [4.98, 4.99]);
        expect(takeStarts(0)[0]).toBe(4.98);
    });

    /** A looped clip from beat 0 with one take, read from source beat 0, comped over the given regions. */
    function projectLoopedTake(
        { endBeat, loopLength }: { endBeat: number; loopLength: number },
        regions: readonly { startBeat: number; endBeat: number }[],
        notes: ReturnType<typeof chordRows>
    ) {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'track', kind: 'midi', name: 'MIDI' })],
        });
        if (addClip({ id: 'clip', trackId: 'track', startBeat: 0, endBeat, name: 'Clip', type: 'midi' }) === null) {
            throw new Error('Expected MIDI clip');
        }
        const added = trackStore.value?.tracks[0]?.clips[0];
        const lane = takeLaneStore.value?.lanes[0];
        const take = lane?.takes.find((candidate) => candidate.id === 'selected');
        if (!added || !lane || !take?.midiSource) {
            throw new Error('Expected MIDI clip and selected take');
        }
        const clip = { ...added, loopEnabled: true, loopLength };
        const { recordingPassIndex: _recordingPassIndex, ...unpassedTake } = take;
        const midiSource = {
            ...take.midiSource,
            sourceEntryBeat: 0,
            sourceEndBeat: loopLength,
            phaseHeadBeat: 0,
            passLengthBeats: loopLength,
            rows: { ...take.midiSource.rows, notes: { present: true as const, value: notes } },
        };
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: regions.map((region) => ({ ...region, takeId: 'selected' })),
                    takes: [{ ...unpassedTake, clipId: 'clip', startBeat: 0, endBeat, midiSource }],
                },
            ],
        });
        return { clip, projection: projectPianoRollTakeNotes(clip, 'track', takeLaneStore.value) };
    }

    /** Every row live comp playback sounds, named by comped region and repeat. */
    function soundingTakeRows(clip: Parameters<typeof resolveClipsWithComping>[1][number]): string[] {
        return resolveClipsWithComping('track', [clip])
            .flatMap((fragment) => {
                const source = fragment.midiTakeSource;
                // Fragments without a take source are the gaps, which play the clip's own notes: it has none.
                if (!source || !isFrozenMidiTakeSource(source)) {
                    return [];
                }
                const repeats = frozenMidiTakeRepeats(source, fragment, fragment.startBeat, fragment.endBeat);
                return repeats.flatMap(({ absoluteOccurrenceIndex }) => {
                    const played = projectFrozenMidiTakeWindow({
                        source,
                        fragment,
                        absoluteOccurrenceIndex,
                        fromBeat: fragment.startBeat,
                        toBeat: fragment.endBeat,
                    });
                    return (played?.notes ?? []).map(
                        (note) => `${fragment.startBeat}:${absoluteOccurrenceIndex}:${note.id}`
                    );
                });
            })
            .toSorted();
    }

    it('keeps a take chord inside the loop of a region that only sounds its wrapped tail', async () => {
        const { clip, projection } = projectLoopedTake(
            { endBeat: 12, loopLength: 4 },
            [
                { startBeat: 0, endBeat: 1 },
                { startBeat: 5, endBeat: 9 },
            ],
            chordRows(['x', 'y'], [60, 64], 3.99)
        );
        const before = soundingTakeRows(clip);
        expect(before).toEqual(['0:0:x', '0:0:y', '5:0:x', '5:0:y']);
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [3.99, 3.995]);
        expect(soundingTakeRows(clip)).toEqual(before);
    });

    const belowSeam = 1.5999999999999999;

    it('leaves a take note a rounding error before the loop seam where it is', async () => {
        const anchor = chordRows(['u', 'v'], [48, 52], 0.5);
        const seam = chordRows(['x', 'y'], [60, 64], belowSeam);
        const { clip, projection } = projectLoopedTake(
            { endBeat: 3.2, loopLength: 1.6 },
            [{ startBeat: 0, endBeat: 3.2 }],
            [...anchor, ...seam]
        );
        const before = soundingTakeRows(clip);
        expect(before).toContain('0:1:y');
        renderTakeMenu(projection, new Set(projection.notes.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [0.5, 0.54, belowSeam, belowSeam]);
        expect(takeStarts(0).slice(2)).toEqual([belowSeam, belowSeam]);
        expect(soundingTakeRows(clip)).toEqual(before);
    });

    it('records no history entry when the only take chord is a rounding error before the loop seam', async () => {
        const { projection } = projectLoopedTake(
            { endBeat: 3.2, loopLength: 1.6 },
            [{ startBeat: 0, endBeat: 3.2 }],
            chordRows(['x', 'y'], [60, 64], belowSeam)
        );
        const historyLength = undoStore.value?.past.length;
        expect(takeStarts(0)).toEqual([belowSeam, belowSeam]);

        const completed = await transformPianoRollTakeNotes(
            projection,
            'clip',
            new Set(projection.notes.map((note) => note.id)),
            { kind: 'strum', direction: 'up', amount: 0.04 },
            'Strum MIDI take notes up'
        );

        expect(completed).toBe(true);
        expect(undoStore.value?.past.length).toBe(historyLength);
        expect(takeStarts(0)).toEqual([belowSeam, belowSeam]);
    });

    it('does not strum notes of two takes as one chord across their region boundary', async () => {
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'selected' },
                        { startBeat: 4, endBeat: 8, takeId: 'unselected' },
                    ],
                    takes: lane.takes.map((take) => {
                        const sourceClipId = take.id === 'selected' ? 'source' : 'other-source';
                        const midiSource = take.midiSource && { ...take.midiSource, sourceClipId };
                        return { ...take, clipId: 'clip', recordingPassIndex: undefined, midiSource };
                    }),
                },
            ],
        });
        setSourceNotes('source', chordRows(['x'], [60], 8.97));
        setSourceNotes('other-source', chordRows(['y'], [67], 5));
        const before = structuredClone(rows());
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 8 },
            'track',
            takeLaneStore.value
        );
        expect(projection.notes.map((note) => Math.round(note.startBeat * 100) / 100)).toEqual([3.97, 4]);

        const completed = await transformPianoRollTakeNotes(
            projection,
            'clip',
            new Set(projection.notes.map((note) => note.id)),
            { kind: 'strum', direction: 'up', amount: 0.04 },
            'Strum MIDI take notes up'
        );

        expect(completed).toBe(true);
        expect(rows()).toEqual(before);
    });

    it('leaves a base note held through a covered window and keeps the gap chord on its onset', async () => {
        mixedGapProjection();
        const gapRows = [
            { id: 'base-held', pitch: 48, startBeat: 3, duration: 2, velocity: 80 },
            ...chordRows(['base-low', 'base-high'], [60, 67], 4),
        ];
        midiStore.set({ ccByClipId: {}, pitchBendByClipId: {}, notesByClipId: { clip: gapRows } });
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 12 },
            'track',
            takeLaneStore.value,
            gapRows
        );
        const views = [...projection.baseNotes, ...projection.notes];
        renderTakeMenu(projection, new Set(views.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        const baseStarts = () => (midiStore.value?.notesByClipId.clip ?? []).map((note) => note.startBeat);
        await waitFor(() => expect(baseStarts()[2]).toBeCloseTo(4.04, 9));
        expect(baseStarts().slice(0, 2)).toEqual([3, 4]);
    });

    it('keeps a base gap chord before the take window that follows it', async () => {
        mixedGapProjection();
        const gapChord = chordRows(['base-low', 'base-high'], [60, 67], 7.98);
        midiStore.set({ ccByClipId: {}, pitchBendByClipId: {}, notesByClipId: { clip: gapChord } });
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 12 },
            'track',
            takeLaneStore.value,
            gapChord
        );
        renderTakeMenu(projection, new Set(['base-low', 'base-high']), 5);

        fireEvent.click(screen.getByText('↑ Up'));

        const baseStarts = () => (midiStore.value?.notesByClipId.clip ?? []).map((note) => note.startBeat);
        await waitFor(() => expect(baseStarts()[1]).toBeCloseTo(7.99, 9));
        expect(baseStarts()[0]).toBe(7.98);
        await undo();
        expect(baseStarts()).toEqual([7.98, 7.98]);
        await redo();
        expect(baseStarts()[1]).toBeCloseTo(7.99, 9);
    });

    it('keeps source-zero take and base notes at the origin while humanizing a mixed phrase', async () => {
        mixedGapProjection();
        const lane = takeLaneStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected take lane');
        }
        const takeNote = { id: 'take-zero', pitch: 62, startBeat: 0, duration: 0.5, velocity: 87 };
        const baseNote = { id: 'base-zero', pitch: 62, startBeat: 0, duration: 0.5, velocity: 87 };
        takeLaneStore.set({
            lanes: [
                {
                    ...lane,
                    activeCompRegions: [{ startBeat: 8, endBeat: 12, takeId: 'second' }],
                    takes: lane.takes.map((take) => {
                        if (take.midiSource?.sourceClipId !== 'second-source') {
                            return take;
                        }
                        return {
                            ...take,
                            midiSource: {
                                ...take.midiSource,
                                sourceEntryBeat: 0,
                                sourceEndBeat: 4,
                                phaseHeadBeat: 8,
                                rows: { ...take.midiSource.rows, notes: { present: true as const, value: [takeNote] } },
                            },
                        };
                    }),
                },
            ],
        });
        midiStore.set({ ccByClipId: {}, pitchBendByClipId: {}, notesByClipId: { clip: [baseNote] } });
        flushAutomergeStorageWrites();
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 12 },
            'track',
            takeLaneStore.value,
            [baseNote]
        );
        const takeView = projection.notes.find((note) => {
            return projection.ownersByViewId.get(note.id)?.row.id === takeNote.id;
        });
        const baseView = projection.baseNotes.find((note) => {
            return projection.baseOwnersByViewId.get(note.id)?.row.id === baseNote.id;
        });
        if (!takeView || !baseView) {
            throw new Error('Expected source-zero take and base views');
        }
        expect(projection.ownersByViewId.get(takeView.id)?.row.startBeat).toBe(0);
        expect(projection.baseOwnersByViewId.get(baseView.id)?.row.startBeat).toBe(0);
        expect(takeView.startBeat).toBe(8);
        expect(baseView.startBeat).toBe(0);

        let seed = 0;
        for (let candidate = 1; candidate <= 1000; candidate += 1) {
            const random = createSeededRandom(candidate);
            if (random() < 0.5 && random() < 0.5) {
                seed = candidate;
                break;
            }
        }
        if (seed === 0) {
            throw new Error('Expected a seed with two negative timing draws');
        }
        const beforeTakes = structuredClone(rows());
        const beforeBase = structuredClone(midiStore.value?.notesByClipId.clip);
        const historyLength = undoHistoryStore.value!.past.length;
        expect(
            await transformPianoRollTakeNotes(
                projection,
                'clip',
                new Set([takeView.id, baseView.id]),
                { kind: 'humanize', timingAmount: 1, velocityAmount: 1, seed, selected: true },
                'Humanize MIDI take notes'
            )
        ).toBe(true);
        const takeAfter = rows()?.[2]?.find((note) => note.id === takeNote.id);
        const baseAfter = midiStore.value?.notesByClipId.clip?.find((note) => note.id === baseNote.id);
        expect(takeAfter?.startBeat).toBe(0);
        expect(baseAfter?.startBeat).toBe(0);
        expect(baseAfter!.velocity).toBeGreaterThan(takeAfter!.velocity);
        const entries = undoHistoryStore.value!.past.slice(historyLength);
        expect(entries).toHaveLength(2);
        expect(entries.map((entry) => entry.kind)).toEqual(['action', 'action']);
        expect(entries[0]?.groupId).toBeDefined();
        expect(entries[1]?.groupId).toBe(entries[0]?.groupId);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(rows()).toEqual(beforeTakes);
        expect(midiStore.value?.notesByClipId.clip).toEqual(beforeBase);
    });

    it('humanizes a mixed phrase by displayed onset in one undo group', async () => {
        mixedGapProjection();
        const laterTake = { id: 'later-take', pitch: 62, startBeat: 9.4, duration: 0.5, velocity: 87 };
        setSourceNotes('second-source', [laterTake]);
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 12 },
            'track',
            takeLaneStore.value,
            midiStore.value?.notesByClipId.clip
        );
        const takeView = projection.notes.find((note) => {
            return projection.ownersByViewId.get(note.id)?.row.id === laterTake.id;
        });
        const baseView = projection.baseNotes.find(
            (note) => projection.baseOwnersByViewId.get(note.id)?.row.id === baseGapRow.id
        );
        if (!takeView || !baseView) {
            throw new Error('Expected mixed phrase views');
        }
        expect(baseView.startBeat).toBeLessThan(takeView.startBeat);
        const takeBefore = structuredClone(rows());
        const baseBefore = structuredClone(midiStore.value?.notesByClipId.clip);
        const historyLength = undoHistoryStore.value!.past.length;

        expect(
            await transformPianoRollTakeNotes(
                projection,
                'clip',
                new Set([takeView.id, baseView.id]),
                { kind: 'humanize', timingAmount: 1, velocityAmount: 1, seed: 17, selected: true },
                'Humanize MIDI take notes'
            )
        ).toBe(true);
        const takeAfter = rows()?.[2]?.find((note) => note.id === 'later-take');
        const baseAfter = midiStore.value?.notesByClipId.clip?.find((note) => note.id === baseGapRow.id);
        expect(takeAfter).toBeDefined();
        expect(baseAfter).toBeDefined();
        expect(baseAfter!.velocity).toBeGreaterThan(takeAfter!.velocity);
        expect(Math.abs(takeAfter!.startBeat - 9.4)).toBeLessThanOrEqual(0.125);
        expect(Math.abs(baseAfter!.startBeat - baseGapRow.startBeat)).toBeLessThanOrEqual(0.125);
        const entries = undoHistoryStore.value!.past.slice(historyLength);
        expect(entries).toHaveLength(2);
        expect(entries.map((entry) => entry.kind)).toEqual(['action', 'action']);
        expect(entries[0]?.groupId).toBeDefined();
        expect(entries[1]?.groupId).toBe(entries[0]?.groupId);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(rows()).toEqual(takeBefore);
        expect(midiStore.value?.notesByClipId.clip).toEqual(baseBefore);
    });

    it('keeps frozen and base gap chords before their own ends in one strum', async () => {
        mixedGapProjection();
        setSourceNotes('source', chordRows(['x', 'y'], [60, 67], 8.98));
        const gapChord = chordRows(['base-low', 'base-high'], [60, 67], 7.98);
        midiStore.set({ ccByClipId: {}, pitchBendByClipId: {}, notesByClipId: { clip: gapChord } });
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 12 },
            'track',
            takeLaneStore.value,
            gapChord
        );
        const selected = [...projection.baseNotes, ...projection.notes].filter(
            (note) =>
                projection.baseOwnersByViewId.has(note.id) ||
                projection.ownersByViewId.get(note.id)?.takeId === 'selected'
        );
        renderTakeMenu(projection, new Set(selected.map((note) => note.id)), 1);

        fireEvent.click(screen.getByText('↑ Up'));

        await expectTakeStarts(0, [8.98, 8.99]);
        await waitFor(() => expect(midiStore.value?.notesByClipId.clip?.[1]?.startBeat).toBeCloseTo(7.99, 9));
    });

    it('records no history entry when no strummed note would move', () => {
        mixedGapProjection();
        const single = [
            { id: 'base-low', pitch: 60, startBeat: 5, duration: 0.5, velocity: 80 },
            { id: 'base-high', pitch: 67, startBeat: 6, duration: 0.5, velocity: 80 },
        ];
        midiStore.set({ ccByClipId: {}, pitchBendByClipId: {}, notesByClipId: { clip: single } });
        const projection = projectPianoRollTakeNotes(
            { id: 'clip', startBeat: 0, endBeat: 12 },
            'track',
            takeLaneStore.value,
            single
        );
        renderTakeMenu(projection, new Set(['base-low', 'base-high']), 5);
        const historyLength = undoStore.value?.past.length;

        fireEvent.click(screen.getByText('↑ Up'));

        expect(undoStore.value?.past.length).toBe(historyLength);
        expect(midiStore.value?.notesByClipId.clip).toEqual(single);
    });
});
