import { trackStore } from '#/modules/Arrangement/stores';
import { copyPianoRollNotes, getCopiedPianoRollNotes } from '#/modules/Arrangement/useCases';
import {
    getMidiClipNotesSnapshot,
    isValidMidiNoteSnapshot,
    projectMidiNoteMenuTransform,
    type projectPianoRollTakeNotes,
    sliceMidiTakeNoteForEdit,
} from '#/modules/MIDI/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { valuesEqual } from '#/utils/structuralEquality';

import { type MidiNote } from '../../models/MidiNoteViewTypes';

import { resolveClipSongGridOriginForTracks } from './audibleNoteWindow';
import { baseRowAction, executeRows, rowAction, type RowAction, type BaseRowAction } from './pianoRollTakeRowActions';

type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;
type FrozenPianoRollNoteOwner = NonNullable<ReturnType<PianoRollTakeNotes['ownersByViewId']['get']>>;

type SelectedOccurrence = { display: MidiNote; owner: FrozenPianoRollNoteOwner };
type BaseGapPianoRollNoteOwner = NonNullable<ReturnType<PianoRollTakeNotes['baseOwnersByViewId']['get']>>;
type MenuTransform = Parameters<typeof projectMidiNoteMenuTransform>[1];
type StrumTransform = Extract<MenuTransform, { kind: 'strum' }>;
/** A take strum finds each chord's end on its owner, so its caller names none. */
type TakeNoteTransform = Exclude<MenuTransform, StrumTransform> | Omit<StrumTransform, 'soundingEndBeats'>;

function originalKey(owner: FrozenPianoRollNoteOwner): string {
    return JSON.stringify([owner.sourceClipId, owner.row.id]);
}

function uniqueOccurrences(projection: PianoRollTakeNotes, selectedNoteIds: ReadonlySet<string>): SelectedOccurrence[] {
    const selected =
        selectedNoteIds.size > 0 ? projection.notes.filter((note) => selectedNoteIds.has(note.id)) : projection.notes;
    const seen = new Set<string>();
    return selected.flatMap((display) => {
        const owner = projection.ownersByViewId.get(display.id);
        if (!owner) {
            return [];
        }
        const key = originalKey(owner);
        if (seen.has(key)) {
            return [];
        }
        seen.add(key);
        return [{ display, owner }];
    });
}

function uniqueBaseOwners(
    projection: PianoRollTakeNotes,
    selectedNoteIds: ReadonlySet<string>
): BaseGapPianoRollNoteOwner[] {
    const seen = new Set<string>();
    return projection.baseNotes.flatMap((note) => {
        if (selectedNoteIds.size > 0 && !selectedNoteIds.has(note.id)) {
            return [];
        }
        const owner = projection.baseOwnersByViewId.get(note.id);
        if (!owner) {
            return [];
        }
        const row = owner.row;
        if (seen.has(row.id)) {
            return [];
        }
        seen.add(row.id);
        return [owner];
    });
}

function uniqueBaseRows(projection: PianoRollTakeNotes, selectedNoteIds: ReadonlySet<string>): MidiNote[] {
    return uniqueBaseOwners(projection, selectedNoteIds).map((owner) => owner.row);
}

function everySelectedOwnerIsKnown(projection: PianoRollTakeNotes, selectedNoteIds: ReadonlySet<string>): boolean {
    return [...selectedNoteIds].every(
        (id) => projection.ownersByViewId.has(id) || projection.baseOwnersByViewId.has(id)
    );
}

function editedSourceRow(owner: FrozenPianoRollNoteOwner, transformed: MidiNote): MidiNote {
    const row = owner.row;
    const startBeat = owner.sourceEntryBeat + transformed.startBeat;
    const duration = transformed.duration;
    let resized = row;
    if (duration !== row.duration) {
        resized = sliceMidiTakeNoteForEdit(row, { fromOffset: startBeat - row.startBeat, duration });
    }
    return { ...resized, startBeat, duration, pitch: transformed.pitch, velocity: transformed.velocity };
}

type StartOwner = {
    readonly showsNoteStart: boolean;
    readonly displayedStartBeat: number;
    readonly soundingEndBeat: number;
};

/** Where a take view stops having room: at its own repeat's end, or sooner where a region cuts its row. */
function takeSoundingEndBeat(projection: PianoRollTakeNotes, owner: FrozenPianoRollNoteOwner): number {
    let roomBeats = Math.min(owner.soundingEndBeat - owner.displayedStartBeat, projection.takeRowRoomBeats(owner));
    // A row a rounding error short of a cut has no room: any delay leaves it a sliver playback drops.
    if (roomBeats <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
        roomBeats = 0;
    }
    return owner.displayedStartBeat + roomBeats;
}

/**
 * For each row, the view showing its start with the least room before it stops sounding, so a strum that fits
 * there fits every repeat. Equal rooms keep the first view in projection order.
 */
function startOwnersByRow<Owner extends StartOwner>(
    views: readonly MidiNote[],
    ownersByViewId: ReadonlyMap<string, Owner>,
    { rowKey, endBeat }: { rowKey: (owner: Owner) => string; endBeat: (owner: Owner) => number }
): Map<string, Owner> {
    const roomBeats = (owner: Owner) => endBeat(owner) - owner.displayedStartBeat;
    const startOwners = new Map<string, Owner>();
    for (const view of views) {
        const owner = ownersByViewId.get(view.id);
        if (!owner?.showsNoteStart) {
            continue;
        }
        const chosen = startOwners.get(rowKey(owner));
        if (!chosen || roomBeats(owner) < roomBeats(chosen) - CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
            startOwners.set(rowKey(owner), owner);
        }
    }
    return startOwners;
}

/**
 * Strum the selected rows where their starts are displayed, one sounding span at a time, so a chord never
 * mixes takes, repeats, or take and base material. A row whose start no view shows stays where it is.
 */
function strumTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>,
    transform: Omit<StrumTransform, 'soundingEndBeats'>
): (RowAction | BaseRowAction)[] {
    const takeEndBeat = (owner: FrozenPianoRollNoteOwner) => takeSoundingEndBeat(projection, owner);
    const takeStarts = startOwnersByRow(projection.notes, projection.ownersByViewId, {
        rowKey: originalKey,
        endBeat: takeEndBeat,
    });
    const baseStarts = startOwnersByRow(projection.baseNotes, projection.baseOwnersByViewId, {
        rowKey: (owner) => owner.row.id,
        endBeat: (owner) => owner.soundingEndBeat,
    });
    const views = [
        ...uniqueOccurrences(projection, selectedNoteIds).flatMap((selected) => {
            const owner = takeStarts.get(originalKey(selected.owner));
            if (!owner) {
                return [];
            }
            const action = (startBeat: number) => rowAction(owner, { ...owner.row, startBeat });
            // One repeat of one performance, whose notes may still be cut at different beats.
            const span = JSON.stringify([owner.laneId, owner.takeId, owner.sourceClipId, owner.occurrenceIndex]);
            return [{ owner, action, span, soundingEndBeat: takeEndBeat(owner) }];
        }),
        ...uniqueBaseOwners(projection, selectedNoteIds).flatMap((selected) => {
            const owner = baseStarts.get(selected.row.id);
            if (!owner) {
                return [];
            }
            const action = (startBeat: number) => baseRowAction(clipId, selected.row, { ...selected.row, startBeat });
            // Base gaps share one span, so a chord stays whole where its notes are cut at different beats.
            return [{ owner, action, span: 'base', soundingEndBeat: owner.soundingEndBeat }];
        }),
    ];
    const spans = Map.groupBy(views, (view) => view.span);
    return [...spans.values()].flatMap((span) => {
        const displayed = span.map(({ owner }) => ({ ...owner.row, startBeat: owner.displayedStartBeat }));
        const soundingEndBeats = span.map(({ soundingEndBeat }) => soundingEndBeat);
        const strummed = projectMidiNoteMenuTransform(displayed, { ...transform, soundingEndBeats });
        return span.map(({ owner, action }, index) => {
            const delay = (strummed[index]?.startBeat ?? owner.displayedStartBeat) - owner.displayedStartBeat;
            return action(owner.row.startBeat + delay);
        });
    });
}

function humanizeSelectedTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>,
    transform: Extract<MenuTransform, { kind: 'humanize' }>
): (RowAction | BaseRowAction)[] | null {
    const takeOwners = uniqueOccurrences(projection, selectedNoteIds).map(({ owner }) => owner);
    const baseOwners = uniqueBaseOwners(projection, selectedNoteIds);
    const views = [
        ...takeOwners.map((owner) => ({
            owner,
            action: (replacement: MidiNote) => rowAction(owner, replacement),
        })),
        ...baseOwners.map((owner) => ({
            owner,
            action: (replacement: MidiNote) => baseRowAction(clipId, owner.row, replacement),
        })),
    ];
    const sourceRows = views.map(({ owner }) => owner.row);
    const contourOnsets = new Map(views.map(({ owner }) => [owner.row, owner.displayedStartBeat]));
    const transformed = projectMidiNoteMenuTransform(sourceRows, { ...transform, contourOnsets });
    const actions: (RowAction | BaseRowAction)[] = [];
    for (const [index, { action }] of views.entries()) {
        const output = transformed[index];
        if (!output) {
            return null;
        }
        actions.push(action(output));
    }
    return actions;
}

function executeChangedRows(actions: readonly (RowAction | BaseRowAction)[], label: string): Promise<boolean> {
    return executeRows(
        actions.filter((action) => !valuesEqual(action.payload.expected, action.payload.replacement)),
        label
    );
}

function buildBaseTakeRowActions(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>,
    transform: Exclude<MenuTransform, StrumTransform>
): BaseRowAction[] | null {
    const baseRows = uniqueBaseRows(projection, selectedNoteIds);
    let resolvedBaseTransform = transform;
    if (transform.kind === 'quantize') {
        resolvedBaseTransform = {
            ...transform,
            gridOriginBeat: resolveClipSongGridOriginForTracks(clipId, trackStore.value?.tracks ?? []),
        };
    }
    const transformedBase = projectMidiNoteMenuTransform(baseRows, resolvedBaseTransform);
    const actions: BaseRowAction[] = [];
    for (const [index, row] of baseRows.entries()) {
        const output = transformedBase[index];
        if (!output) {
            return null;
        }
        let resized = row;
        if (output.duration !== row.duration) {
            resized = sliceMidiTakeNoteForEdit(row, {
                fromOffset: output.startBeat - row.startBeat,
                duration: output.duration,
            });
        }
        actions.push(
            baseRowAction(clipId, row, {
                ...resized,
                startBeat: output.startBeat,
                duration: output.duration,
                pitch: output.pitch,
                velocity: output.velocity,
            })
        );
    }
    return actions;
}

/** Transform each original row once on the recorded source/pass grid, then project all aliases from it. */
export async function transformPianoRollTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>,
    transform: TakeNoteTransform,
    label: string
): Promise<boolean> {
    if (!everySelectedOwnerIsKnown(projection, selectedNoteIds)) {
        return false;
    }
    if (transform.kind === 'strum') {
        return executeChangedRows(strumTakeNotes(projection, clipId, selectedNoteIds, transform), label);
    }
    if (transform.kind === 'humanize' && transform.selected) {
        const actions = humanizeSelectedTakeNotes(projection, clipId, selectedNoteIds, transform);
        if (!actions) {
            return false;
        }
        return executeChangedRows(actions, label);
    }
    const selected = uniqueOccurrences(projection, selectedNoteIds);
    const localNotes = selected.map(({ owner }) => ({
        ...owner.row,
        startBeat: owner.row.startBeat - owner.sourceEntryBeat,
    }));
    const transformed = projectMidiNoteMenuTransform(localNotes, transform);
    const actions: (RowAction | BaseRowAction)[] = [];
    for (const [index, { owner }] of selected.entries()) {
        const output = transformed[index];
        if (!output) {
            return false;
        }
        actions.push(rowAction(owner, editedSourceRow(owner, output)));
    }
    const baseActions = buildBaseTakeRowActions(projection, clipId, selectedNoteIds, transform);
    if (!baseActions) {
        return false;
    }
    return executeChangedRows([...actions, ...baseActions], label);
}

function selectedUniquePianoRollNotes(
    projection: PianoRollTakeNotes,
    selectedNoteIds: ReadonlySet<string>
): MidiNote[] {
    const seen = new Set<string>();
    const selected = [...projection.notes, ...projection.baseNotes].filter((note) => selectedNoteIds.has(note.id));
    return selected.filter((note) => {
        const frozen = projection.ownersByViewId.get(note.id);
        const base = projection.baseOwnersByViewId.get(note.id);
        const key = frozen ? originalKey(frozen) : JSON.stringify(['base', base?.row.id ?? note.id]);
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

export function copyPianoRollTakeNotes(projection: PianoRollTakeNotes, selectedNoteIds: ReadonlySet<string>): void {
    copyPianoRollNotes(selectedUniquePianoRollNotes(projection, selectedNoteIds));
}

function stagePianoRollTakeClipboard(
    projection: PianoRollTakeNotes,
    selectedNoteIds: ReadonlySet<string>
): readonly MidiNote[] | null {
    if (!everySelectedOwnerIsKnown(projection, selectedNoteIds)) {
        return null;
    }
    try {
        const selected = selectedUniquePianoRollNotes(projection, selectedNoteIds);
        return selected.length > 0 && isValidMidiNoteSnapshot(selected) ? structuredClone(selected) : null;
    } catch {
        return null;
    }
}

export async function deletePianoRollTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>,
    label: string
): Promise<boolean> {
    if (!everySelectedOwnerIsKnown(projection, selectedNoteIds)) {
        return false;
    }
    return executeRows(
        [
            ...uniqueOccurrences(projection, selectedNoteIds).map(({ owner }) => rowAction(owner, null)),
            ...uniqueBaseRows(projection, selectedNoteIds).map((row) => baseRowAction(clipId, row, null)),
        ],
        label
    );
}

/** Commit the document first; the app-local clipboard is published only after all selected owners land. */
export async function cutPianoRollTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>
): Promise<boolean> {
    const staged = stagePianoRollTakeClipboard(projection, selectedNoteIds);
    if (!staged || !(await deletePianoRollTakeNotes(projection, clipId, selectedNoteIds, 'Cut MIDI take notes'))) {
        return false;
    }
    copyPianoRollNotes(staged);
    return true;
}

async function insertOccurrences(
    projection: PianoRollTakeNotes,
    clipId: string,
    positions: readonly { note: MidiNote; beat: number }[],
    label: string
): Promise<boolean> {
    const actions: (RowAction | BaseRowAction)[] = [];
    for (const { note, beat } of positions) {
        const owner = projection.insertOwnerAtBeat(beat);
        if (!owner) {
            const sourceBeat = projection.baseSourceBeatAtBeat?.(beat);
            if (sourceBeat === null || sourceBeat === undefined) {
                return false;
            }
            const { id: _viewId, startBeat: _viewBeat, recordingPassIndex: _previousPass, ...fields } = note;
            const baseAlreadyInserted = actions.some((action) => action.type === 'replaceOriginalMidiBaseRow');
            actions.push(
                baseRowAction(
                    clipId,
                    null,
                    { ...fields, id: crypto.randomUUID(), startBeat: sourceBeat },
                    { expectedSlotPresent: baseAlreadyInserted || getMidiClipNotesSnapshot(clipId) !== null }
                )
            );
            continue;
        }
        const id = crypto.randomUUID();
        const sourceAlreadyInserted = actions.some(
            (action) =>
                action.type === 'replaceOriginalMidiTakeRow' && action.payload.sourceClipId === owner.sourceClipId
        );
        const { id: _viewId, startBeat: _viewBeat, recordingPassIndex: _previousPass, ...fields } = note;
        const replacement: MidiNote = { ...fields, id, startBeat: owner.sourceBeat };
        if (owner.recordingPassIndex !== undefined) {
            replacement.recordingPassIndex = owner.recordingPassIndex;
        }
        actions.push({
            type: 'replaceOriginalMidiTakeRow',
            payload: {
                laneId: owner.laneId,
                takeId: owner.takeId,
                sourceClipId: owner.sourceClipId,
                rowId: id,
                rowKind: 'note',
                copyScope: 'capture',
                expected: null,
                replacement,
                expectedSlotPresent: sourceAlreadyInserted ? true : owner.slotPresent,
                replacementSlotPresent: true,
            },
        });
    }
    return executeRows(actions, label);
}

export async function pastePianoRollTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    beat: number
): Promise<boolean> {
    const copied = getCopiedPianoRollNotes();
    if (copied.length === 0) {
        return true;
    }
    const firstBeat = Math.min(...copied.map((note) => note.startBeat));
    return insertOccurrences(
        projection,
        clipId,
        copied.map((note) => ({ note, beat: note.startBeat - firstBeat + beat })),
        'Paste MIDI take notes'
    );
}

export async function duplicatePianoRollTakeNotes(
    projection: PianoRollTakeNotes,
    clipId: string,
    selectedNoteIds: ReadonlySet<string>
): Promise<boolean> {
    if (!everySelectedOwnerIsKnown(projection, selectedNoteIds)) {
        return false;
    }
    const selected = [
        ...uniqueOccurrences(projection, selectedNoteIds).map(({ display }) => display),
        ...projection.baseNotes
            .filter((note) => selectedNoteIds.has(note.id))
            .filter(
                (note, index, notes) =>
                    notes.findIndex(
                        (candidate) =>
                            (projection.baseOwnersByViewId.get(candidate.id)?.row.id ?? candidate.id) ===
                            (projection.baseOwnersByViewId.get(note.id)?.row.id ?? note.id)
                    ) === index
            ),
    ];
    if (selected.length === 0) {
        return true;
    }
    const firstBeat = Math.min(...selected.map((note) => note.startBeat));
    const lastEnd = Math.max(...selected.map((note) => note.startBeat + note.duration));
    const span = lastEnd - firstBeat;
    return insertOccurrences(
        projection,
        clipId,
        selected.map((note) => ({ note, beat: note.startBeat + span })),
        'Duplicate MIDI take notes'
    );
}
