import { logger } from '#/infra/logger/appLogger';
import { copySelectedNotes, pasteNotes } from '#/modules/Arrangement/useCases';
import { executeUserAppAction, pushUndoEntry } from '#/modules/Command/useCases';
import {
    removeMidiNote,
    moveMidiNote,
    setNoteVelocity,
    humanizeNotes,
    getNotesForClip,
    setNotesForClip,
    strumNotes,
    restoreStrumOriginals,
    snapClipToScale,
    getGrooveSourceClipName,
    getGrooveTemplate,
    getGrooveExtractionActionErrorCode,
    getStraightGrooveTemplateId,
    resolveGrooveExtractionTemplateId,
    type projectPianoRollTakeNotes,
} from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { generateSeed } from '#/utils/SeededRandom/SeededRandom';

import { type MidiNote } from '../../../../models/MidiNoteViewTypes';
import {
    copyPianoRollTakeNotes,
    cutPianoRollTakeNotes,
    deletePianoRollTakeNotes,
    duplicatePianoRollTakeNotes,
    pastePianoRollTakeNotes,
    transformPianoRollTakeNotes,
} from '../../../helpers/applyPianoRollTakeMenuAction';
import { type PianoRollMenu } from '../../../helpers/pianoRollConstants';
import { refuseNoteEditOnFrozenTrack } from '../../../helpers/refuseNoteEditOnFrozenTrack';

type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;

export type PianoRollContextMenuModel = {
    menu: NonNullable<PianoRollMenu>;
    clipId: string;
    notes: MidiNote[];
    selectedNoteIds: Set<string>;
    takeProjection?: PianoRollTakeNotes;
    usesFrozenRows: boolean;
    grooveTemplateId: string | null;
    onClose: () => void;
    onSelectAll: () => void;
    onClearSelection: () => void;
    setGrooveTemplateId: (templateId: string | null) => void;
};

export type PianoRollContextMenuHandlers = {
    selectAll: () => void;
    copy: () => void;
    cut: () => void;
    paste: () => void;
    duplicate: () => void;
    quantize: (gridSize: number) => void;
    quantizeLength: (gridSize: number) => void;
    transpose: (semitones: number) => void;
    snapToScale: () => void;
    invert: () => void;
    retrograde: () => void;
    scaleVelocity: (factor: number) => void;
    setVelocity: (velocity: number) => void;
    humanize: (amount: number, label: string) => void;
    strum: (direction: 'up' | 'down') => void;
    aiComplete: () => void;
    extractGroove: () => void;
    applyGroove: () => void;
    deleteSelected: () => void;
};

/**
 * Whole-clip note snapshot for undo closures: complete note objects — id and
 * every optional performance field — detached from the store array. Undo must
 * restore the exact prior notes, and `addMidiNote` can only rebuild a stripped
 * pitch/start/duration/velocity copy under a fresh id.
 */
function cloneNote(node: MidiNote): MidiNote {
    return { ...node, id: node.id };
}

function snapshotClipNotes(clipId: string): MidiNote[] {
    return getNotesForClip(clipId).map(cloneNote);
}

function runFrozen(work: Promise<boolean>, label: string): void {
    void work
        .then((completed) => {
            if (!completed) {
                logger.warn(`${label} conflicts with selected MIDI take source`);
                notifyUser(`${label} could not be applied because the selected take changed.`, 'warning');
            }
            return completed;
        })
        .catch((error) => logger.warn(`Could not ${label.toLowerCase()} selected MIDI take notes`, error));
}

function transformFrozen(
    model: PianoRollContextMenuModel,
    transform: Parameters<typeof transformPianoRollTakeNotes>[3],
    label: string
): void {
    if (model.usesFrozenRows && model.takeProjection) {
        runFrozen(
            transformPianoRollTakeNotes(model.takeProjection, model.clipId, model.selectedNoteIds, transform, label),
            label
        );
    }
}

async function deleteFrozenSelection(model: PianoRollContextMenuModel, label: string): Promise<boolean> {
    if (!model.takeProjection) {
        return false;
    }
    const deleted = await deletePianoRollTakeNotes(model.takeProjection, model.clipId, model.selectedNoteIds, label);
    if (!deleted) {
        return false;
    }
    model.onClearSelection();
    return true;
}

function runReadOnlyAction(model: PianoRollContextMenuModel, action: () => void): void {
    action();
    model.onClose();
}

function runGuardedAction(model: PianoRollContextMenuModel, action: () => void): void {
    if (!refuseNoteEditOnFrozenTrack([model.clipId])) {
        action();
    }
    model.onClose();
}

function copySelection(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows && model.takeProjection) {
        copyPianoRollTakeNotes(model.takeProjection, model.selectedNoteIds);
    } else {
        copySelectedNotes(model.clipId, [...model.selectedNoteIds]);
    }
}

function cutSelection(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows && model.takeProjection) {
        runFrozen(
            cutPianoRollTakeNotes(model.takeProjection, model.clipId, model.selectedNoteIds).then((completed) => {
                if (completed) {
                    model.onClearSelection();
                }
                return completed;
            }),
            'Cut'
        );
        return;
    }
    const cutNotes = model.notes.filter((node) => model.selectedNoteIds.has(node.id)).map((node) => cloneNote(node));
    const notesBefore = snapshotClipNotes(model.clipId);
    copySelectedNotes(model.clipId, [...model.selectedNoteIds]);
    for (const id of model.selectedNoteIds) {
        removeMidiNote(model.clipId, id);
    }
    const notesAfter = snapshotClipNotes(model.clipId);
    if (cutNotes.length > 0) {
        pushUndoEntry(
            `Cut ${cutNotes.length} note${cutNotes.length > 1 ? 's' : ''}`,
            () => setNotesForClip(model.clipId, notesBefore),
            () => setNotesForClip(model.clipId, notesAfter)
        );
    }
    model.onClearSelection();
}

function pasteSelection(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows && model.takeProjection) {
        runFrozen(pastePianoRollTakeNotes(model.takeProjection, model.clipId, model.menu.beat), 'Paste');
        return;
    }
    const notesBefore = snapshotClipNotes(model.clipId);
    pasteNotes(model.clipId, model.menu.beat);
    const notesAfter = snapshotClipNotes(model.clipId);
    const pastedCount = notesAfter.length - notesBefore.length;
    if (pastedCount > 0) {
        pushUndoEntry(
            `Paste ${pastedCount} note${pastedCount > 1 ? 's' : ''}`,
            () => setNotesForClip(model.clipId, notesBefore),
            () => setNotesForClip(model.clipId, notesAfter)
        );
    }
}

function duplicateSelection(model: PianoRollContextMenuModel): void {
    if (model.takeProjection) {
        runFrozen(duplicatePianoRollTakeNotes(model.takeProjection, model.clipId, model.selectedNoteIds), 'Duplicate');
    }
}

function withSelectionPayload<Payload extends { clipId: string }>(
    payload: Payload,
    selectedNoteIds: ReadonlySet<string>
): Payload | (Payload & { noteIds: string[] }) {
    if (selectedNoteIds.size === 0) {
        return payload;
    }
    return { ...payload, noteIds: [...selectedNoteIds] };
}

function quantizeSelection(model: PianoRollContextMenuModel, gridSize: number): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'quantize', gridSize }, 'Quantize MIDI take notes');
        return;
    }
    const payload = withSelectionPayload({ clipId: model.clipId, gridSize }, model.selectedNoteIds);
    void executeUserAppAction({ type: 'quantizeNotes', payload }).catch(() => logger.warn('Could not quantize notes'));
}

function quantizeLengthSelection(model: PianoRollContextMenuModel, gridSize: number): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'quantize-length', gridSize }, 'Quantize MIDI take lengths');
        return;
    }
    const payload = withSelectionPayload({ clipId: model.clipId, gridSize }, model.selectedNoteIds);
    void executeUserAppAction({ type: 'quantizeNoteLengths', payload }).catch(() =>
        logger.warn('Could not quantize note lengths')
    );
}

function transposeSelection(model: PianoRollContextMenuModel, semitones: number): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'transpose', semitones }, 'Transpose MIDI take notes');
        return;
    }
    const payload = withSelectionPayload({ clipId: model.clipId, semitones }, model.selectedNoteIds);
    void executeUserAppAction({ type: 'transposeNotes', payload }).catch(() =>
        logger.warn('Could not transpose notes')
    );
}

function snapSelectionToScale(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'snap-scale' }, 'Snap MIDI take notes to scale');
        return;
    }
    const before = getNotesForClip(model.clipId).map(cloneNote);
    snapClipToScale(model.clipId);
    const after = getNotesForClip(model.clipId).map(cloneNote);
    pushUndoEntry(
        'Snap notes to scale',
        () => {
            for (const node of before) {
                moveMidiNote(model.clipId, node.id, node.pitch, node.startBeat);
            }
        },
        () => {
            for (const node of after) {
                moveMidiNote(model.clipId, node.id, node.pitch, node.startBeat);
            }
        }
    );
}

function invertSelection(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'invert' }, 'Invert MIDI take notes');
        return;
    }
    void executeUserAppAction({ type: 'invertNotes', payload: { clipId: model.clipId } }).catch(() =>
        logger.warn('Could not invert notes')
    );
}

function retrogradeSelection(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'retrograde' }, 'Reverse MIDI take notes');
        return;
    }
    void executeUserAppAction({ type: 'retrogradeNotes', payload: { clipId: model.clipId } }).catch(() =>
        logger.warn('Could not retrograde notes')
    );
}

function scaleSelectionVelocity(model: PianoRollContextMenuModel, factor: number): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'scale-velocity', factor }, 'Scale MIDI take velocities');
        return;
    }
    void executeUserAppAction({ type: 'scaleAllVelocities', payload: { clipId: model.clipId, factor } }).catch(() =>
        logger.warn('Could not scale velocities')
    );
}

function setSelectionVelocity(model: PianoRollContextMenuModel, velocity: number): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'set-velocity', velocity }, 'Set MIDI take velocities');
        return;
    }
    void executeUserAppAction({ type: 'setAllVelocities', payload: { clipId: model.clipId, velocity } }).catch(() =>
        logger.warn('Could not set velocities')
    );
}

function humanizeSelection(model: PianoRollContextMenuModel, amount: number, label: string): void {
    if (model.usesFrozenRows) {
        transformFrozen(
            model,
            { kind: 'humanize', timingAmount: amount, seed: generateSeed() },
            `Humanize MIDI take notes (${label})`
        );
        return;
    }
    const before = getNotesForClip(model.clipId).map((node) => ({
        id: node.id,
        startBeat: node.startBeat,
        velocity: node.velocity,
    }));
    humanizeNotes(model.clipId, amount);
    const after = getNotesForClip(model.clipId).map((node) => ({
        id: node.id,
        startBeat: node.startBeat,
        velocity: node.velocity,
    }));
    const pitchOf = (id: string): number => model.notes.find((output) => output.id === id)?.pitch ?? 60;
    pushUndoEntry(
        `Humanize (${label})`,
        () => {
            for (const node of before) {
                moveMidiNote(model.clipId, node.id, pitchOf(node.id), node.startBeat);
                setNoteVelocity(model.clipId, node.id, node.velocity);
            }
        },
        () => {
            for (const node of after) {
                moveMidiNote(model.clipId, node.id, pitchOf(node.id), node.startBeat);
                setNoteVelocity(model.clipId, node.id, node.velocity);
            }
        }
    );
}

function strumSelection(model: PianoRollContextMenuModel, direction: 'up' | 'down'): void {
    if (model.usesFrozenRows) {
        transformFrozen(model, { kind: 'strum', direction, amount: 0.04 }, `Strum MIDI take notes ${direction}`);
        return;
    }
    const ids = [...model.selectedNoteIds];
    // Redo replays the transform by re-invoking it, so the seed is captured
    // once here and handed to both calls. Without it a randomised strum would
    // redo onto different offsets than the ones it undid.
    const seed = generateSeed();
    const originals = strumNotes(model.clipId, ids, 0.04, direction, seed);
    if (originals) {
        pushUndoEntry(
            `Strum ${direction}`,
            () => restoreStrumOriginals(model.clipId, originals),
            () => strumNotes(model.clipId, ids, 0.04, direction, seed)
        );
    }
}

function deleteSelection(model: PianoRollContextMenuModel): void {
    if (model.usesFrozenRows && model.takeProjection) {
        runFrozen(deleteFrozenSelection(model, 'Delete MIDI take notes'), 'Delete');
        return;
    }
    const deletedNotes = model.notes
        .filter((node) => model.selectedNoteIds.has(node.id))
        .map((node) => cloneNote(node));
    const notesBefore = snapshotClipNotes(model.clipId);
    for (const id of model.selectedNoteIds) {
        removeMidiNote(model.clipId, id);
    }
    const notesAfter = snapshotClipNotes(model.clipId);
    if (deletedNotes.length > 0) {
        pushUndoEntry(
            `Delete ${deletedNotes.length} note${deletedNotes.length > 1 ? 's' : ''}`,
            () => setNotesForClip(model.clipId, notesBefore),
            () => setNotesForClip(model.clipId, notesAfter)
        );
    }
    model.onClearSelection();
}

async function generateAiCompletion(clipId: string): Promise<void> {
    if (refuseNoteEditOnFrozenTrack([clipId])) {
        return;
    }
    try {
        await executeUserAppAction(
            { type: 'completeMidi', payload: { clipId, direction: 'forward', bars: 4 } },
            { source: 'ai' }
        );
    } catch (error) {
        logger.warn('AI MIDI completion failed', error);
    }
}

async function requestGrooveExtraction(clipId: string): Promise<string | null> {
    const sourceName = getGrooveSourceClipName(clipId) ?? clipId;
    try {
        await executeUserAppAction({ type: 'extractGroove', payload: { clipId, sourceName } });
    } catch (error) {
        if (getGrooveExtractionActionErrorCode(error) !== 'empty-source') {
            throw error;
        }
        notifyUser('This clip has no notes to extract a groove from.', 'warning');
        return null;
    }
    const resolved = resolveGrooveExtractionTemplateId({ clipId, sourceName, subdivision: '1/16' });
    const extractedTemplate = resolved.status === 'extracted' ? getGrooveTemplate(resolved.templateId) : undefined;
    return extractedTemplate?.id ?? getStraightGrooveTemplateId();
}

async function applyGroove(clipId: string, grooveTemplateId: string | null): Promise<void> {
    // A groove assignment is part of the clip's content, locked with its notes.
    if (!grooveTemplateId || refuseNoteEditOnFrozenTrack([clipId])) {
        return;
    }
    await executeUserAppAction({
        type: 'applyGroove',
        payload: { clipId, grooveId: grooveTemplateId, amount: 0.5 },
    });
}

function createClipboardHandlers(
    model: PianoRollContextMenuModel
): Pick<PianoRollContextMenuHandlers, 'selectAll' | 'copy' | 'cut' | 'paste' | 'duplicate'> {
    return {
        selectAll: () => runReadOnlyAction(model, () => model.onSelectAll()),
        copy: () => runReadOnlyAction(model, () => copySelection(model)),
        cut: () => runGuardedAction(model, () => cutSelection(model)),
        paste: () => runGuardedAction(model, () => pasteSelection(model)),
        duplicate: () => runGuardedAction(model, () => duplicateSelection(model)),
    };
}

function createTransformHandlers(
    model: PianoRollContextMenuModel
): Pick<
    PianoRollContextMenuHandlers,
    'quantize' | 'quantizeLength' | 'transpose' | 'snapToScale' | 'invert' | 'retrograde'
> {
    return {
        quantize: (gridSize) => runGuardedAction(model, () => quantizeSelection(model, gridSize)),
        quantizeLength: (gridSize) => runGuardedAction(model, () => quantizeLengthSelection(model, gridSize)),
        transpose: (semitones) => runGuardedAction(model, () => transposeSelection(model, semitones)),
        snapToScale: () => runGuardedAction(model, () => snapSelectionToScale(model)),
        invert: () => runGuardedAction(model, () => invertSelection(model)),
        retrograde: () => runGuardedAction(model, () => retrogradeSelection(model)),
    };
}

function createVelocityHandlers(
    model: PianoRollContextMenuModel
): Pick<PianoRollContextMenuHandlers, 'scaleVelocity' | 'setVelocity' | 'humanize' | 'strum'> {
    return {
        scaleVelocity: (factor) => runGuardedAction(model, () => scaleSelectionVelocity(model, factor)),
        setVelocity: (velocity) => runGuardedAction(model, () => setSelectionVelocity(model, velocity)),
        humanize: (amount, label) => runGuardedAction(model, () => humanizeSelection(model, amount, label)),
        strum: (direction) => runGuardedAction(model, () => strumSelection(model, direction)),
    };
}

function createGrooveHandlers(
    model: PianoRollContextMenuModel
): Pick<PianoRollContextMenuHandlers, 'aiComplete' | 'extractGroove' | 'applyGroove' | 'deleteSelected'> {
    return {
        aiComplete: () => {
            void generateAiCompletion(model.clipId);
            model.onClose();
        },
        extractGroove: () => {
            void requestGrooveExtraction(model.clipId)
                .then((templateId) => {
                    if (templateId !== null) {
                        model.setGrooveTemplateId(templateId);
                    }
                    return templateId;
                })
                .catch(() => logger.warn('Could not extract groove'));
        },
        applyGroove: () => {
            void applyGroove(model.clipId, model.grooveTemplateId).catch(() => logger.warn('Could not assign groove'));
            model.onClose();
        },
        deleteSelected: () => runGuardedAction(model, () => deleteSelection(model)),
    };
}

export function createPianoRollContextMenuHandlers(model: PianoRollContextMenuModel): PianoRollContextMenuHandlers {
    return {
        ...createClipboardHandlers(model),
        ...createTransformHandlers(model),
        ...createVelocityHandlers(model),
        ...createGrooveHandlers(model),
    };
}
