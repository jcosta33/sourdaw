import { type KeyboardEvent } from 'react';

import { pushUndoEntry } from '#/modules/Command/useCases';
import { stepRecordStore } from '#/modules/MIDI/stores';
import {
    setNoteVelocity,
    stepRecordAdvance,
    stepRecordNoteOff,
    stepRecordNoteOn,
    stepRecordRetreat,
    stepRecordStepDown,
    stepRecordStepUp,
} from '#/modules/MIDI/useCases';

import {
    type PianoRollInteractionContext,
    buildNoteOwnershipMaps,
    editFrozenNote,
    findProjectionForViewId,
    storedNoteId,
} from './interactionModel';

type VelocityTarget = { viewId: string; id: string; clipId: string; velocity: number };

const STEP_INPUT_VELOCITY_PRESETS: Record<string, number> = {
    '1': 18,
    '2': 36,
    '3': 54,
    '4': 72,
    '5': 90,
    '6': 108,
    '7': 127,
};

function handleStepRecordNavigation(event: KeyboardEvent<HTMLCanvasElement>): boolean {
    if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepRecordAdvance();
        return true;
    }
    if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepRecordRetreat();
        return true;
    }
    if (event.key === 'ArrowUp') {
        event.preventDefault();
        stepRecordStepUp();
        return true;
    }
    if (event.key === 'ArrowDown') {
        event.preventDefault();
        stepRecordStepDown();
        return true;
    }
    return false;
}

function handleStepInputShortcut(event: KeyboardEvent<HTMLCanvasElement>): void {
    if (event.key === 'Enter') {
        event.preventDefault();
        stepRecordAdvance();
        return;
    }
    if (event.key === 'Backspace') {
        event.preventDefault();
        stepRecordRetreat();
        return;
    }
    if (handleStepRecordNavigation(event)) {
        return;
    }
    if (event.key === ' ') {
        if (event.ctrlKey) {
            event.preventDefault();
            const state = stepRecordStore.value;
            if (state) {
                stepRecordNoteOn(state.currentPitch);
                stepRecordNoteOff(state.currentPitch);
            }
        }
    }
}

function collectVelocityTargets(ctx: PianoRollInteractionContext): VelocityTarget[] {
    const { args } = ctx;
    const { noteToClip, allNotesMap } = buildNoteOwnershipMaps(args.notes, args.clipId, args.openedClipNotes);
    const selectedNotesWithClip: VelocityTarget[] = [];
    for (const id of args.selectedNoteIds) {
        const note = allNotesMap.get(id);
        const ownerClip = noteToClip.get(id);
        if (note && ownerClip) {
            selectedNotesWithClip.push({
                viewId: id,
                id: storedNoteId(args.takeProjections, id),
                clipId: ownerClip,
                velocity: note.velocity,
            });
        }
    }
    return selectedNotesWithClip;
}

function applyVelocityPreset(
    ctx: PianoRollInteractionContext,
    preset: number,
    selectedNotesWithClip: VelocityTarget[]
): void {
    const { args } = ctx;
    const editedOriginalRows = new Set<string>();
    const editedBaseRows = new Set<string>();
    const baseNotesWithClip = selectedNotesWithClip.filter((item) => {
        const owner = findProjectionForViewId(args.takeProjections, item.viewId)?.ownersByViewId.get(item.viewId);
        if (!owner) {
            const key = JSON.stringify([item.clipId, item.id]);
            if (editedBaseRows.has(key)) {
                return false;
            }
            editedBaseRows.add(key);
            return true;
        }
        const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
        if (!editedOriginalRows.has(key)) {
            editedOriginalRows.add(key);
            editFrozenNote(args.takeProjections, item.viewId, { velocity: preset });
        }
        return false;
    });
    for (const item of baseNotesWithClip) {
        setNoteVelocity(item.clipId, item.id, preset);
    }
    if (baseNotesWithClip.length > 0) {
        pushUndoEntry(
            'Set velocity',
            () => {
                for (const output of baseNotesWithClip) {
                    setNoteVelocity(output.clipId, output.id, output.velocity);
                }
            },
            () => {
                for (const output of baseNotesWithClip) {
                    setNoteVelocity(output.clipId, output.id, preset);
                }
            }
        );
    }
}

export function handlePianoRollStepInputKeys(
    ctx: PianoRollInteractionContext,
    event: KeyboardEvent<HTMLCanvasElement>
): void {
    handleStepInputShortcut(event);
    const preset = STEP_INPUT_VELOCITY_PRESETS[event.key];
    if (preset === undefined) {
        return;
    }
    event.preventDefault();
    const targets = collectVelocityTargets(ctx);
    applyVelocityPreset(ctx, preset, targets);
}
