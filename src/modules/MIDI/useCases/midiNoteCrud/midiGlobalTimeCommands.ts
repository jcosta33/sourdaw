import { midiGlobalTimeOperationValidation } from './midiGlobalTimeOperationValidation';

import type { MidiGlobalTimeCommand } from '../../services/transformMidiGlobalTimeState';
import type { MidiStoreState } from '../../stores/midiStore';
import type {
    DeleteMidiGlobalTimeOperation,
    DuplicateMidiGlobalTimeOperation,
    IndexedMidiClip,
    ValidatedPreparationInput,
} from './midiGlobalTimeOperationValidation';

type DeleteCommandContext = {
    state: MidiStoreState;
    clipsById: ReadonlyMap<string, IndexedMidiClip>;
    sourceIds: Set<string>;
    targetIds: Set<string>;
    removalIds: Set<string>;
    commands: MidiGlobalTimeCommand[];
};

function createShiftCommand(
    clipsById: ReadonlyMap<string, IndexedMidiClip>,
    atBeat: number,
    beatDelta: number
): MidiGlobalTimeCommand {
    return { type: 'shift', atBeat, beatDelta, clips: [...clipsById.values()] };
}

function splitTargetIsAvailable(
    split: DeleteMidiGlobalTimeOperation['splits'][number],
    context: DeleteCommandContext
): boolean {
    return (
        !context.sourceIds.has(split.sourceClipId) &&
        !context.targetIds.has(split.newClipId) &&
        split.sourceClipId !== split.newClipId &&
        midiGlobalTimeOperationValidation.isEligibleTarget(split.sourceClipId, context.clipsById) &&
        !context.clipsById.has(split.newClipId) &&
        !midiGlobalTimeOperationValidation.hasMidiData(context.state, split.newClipId)
    );
}

function appendSplitCommand(
    split: DeleteMidiGlobalTimeOperation['splits'][number],
    context: DeleteCommandContext
): boolean {
    if (!splitTargetIsAvailable(split, context)) {
        return false;
    }

    context.sourceIds.add(split.sourceClipId);
    context.targetIds.add(split.newClipId);
    const command: Extract<MidiGlobalTimeCommand, { type: 'split-notes' }> = {
        type: 'split-notes',
        sourceClipId: split.sourceClipId,
        targetClipId: split.newClipId,
        splitBeat: split.splitBeat,
    };
    if (split.discardBeforeBeat !== undefined) {
        command.discardBeforeBeat = split.discardBeforeBeat;
    }
    if (split.retainOnSourceWindows !== undefined) {
        command.retainOnSourceWindows = split.retainOnSourceWindows;
    }
    if (split.copiesLoopMaterial === true) {
        command.copiesLoopMaterial = true;
    }
    context.commands.push(command);
    return true;
}

function appendRemovalCommand(clipId: string, context: DeleteCommandContext): boolean {
    const isPlannedTarget = context.targetIds.has(clipId);
    const isEligibleExistingClip = midiGlobalTimeOperationValidation.isEligibleTarget(clipId, context.clipsById);
    if (context.removalIds.has(clipId) || (!isPlannedTarget && !isEligibleExistingClip)) {
        return false;
    }
    context.removalIds.add(clipId);
    context.commands.push({ type: 'remove-clips', clipIds: [clipId] });
    return true;
}

function createDeleteCommands(
    state: MidiStoreState,
    operation: DeleteMidiGlobalTimeOperation,
    clipsById: ReadonlyMap<string, IndexedMidiClip>
): readonly MidiGlobalTimeCommand[] | null {
    const context: DeleteCommandContext = {
        state,
        clipsById,
        sourceIds: new Set(),
        targetIds: new Set(),
        removalIds: new Set(),
        commands: [],
    };

    for (const split of operation.splits) {
        if (!appendSplitCommand(split, context)) {
            return null;
        }
    }

    for (const sourceId of context.sourceIds) {
        if (context.targetIds.has(sourceId)) {
            return null;
        }
    }

    for (const clipId of operation.removeClipIds) {
        if (!appendRemovalCommand(clipId, context)) {
            return null;
        }
    }

    return context.commands;
}

function createDuplicateCommands(
    state: MidiStoreState,
    operation: DuplicateMidiGlobalTimeOperation,
    clipsById: ReadonlyMap<string, IndexedMidiClip>
): readonly MidiGlobalTimeCommand[] | null {
    const durationBeats = operation.endBeat - operation.startBeat;
    const commands: MidiGlobalTimeCommand[] = [createShiftCommand(clipsById, operation.endBeat, durationBeats)];
    const sourceIds = new Set<string>();
    const targetIds = new Set<string>();

    for (const copy of operation.copies) {
        if (
            sourceIds.has(copy.sourceClipId) ||
            targetIds.has(copy.newClipId) ||
            copy.sourceClipId === copy.newClipId ||
            !midiGlobalTimeOperationValidation.isEligibleTarget(copy.sourceClipId, clipsById) ||
            clipsById.has(copy.newClipId) ||
            midiGlobalTimeOperationValidation.hasMidiData(state, copy.newClipId)
        ) {
            return null;
        }

        sourceIds.add(copy.sourceClipId);
        targetIds.add(copy.newClipId);
        commands.push({ type: 'copy-notes', sourceClipId: copy.sourceClipId, targetClipId: copy.newClipId });
    }

    for (const sourceId of sourceIds) {
        if (targetIds.has(sourceId)) {
            return null;
        }
    }

    return commands;
}

export function createMidiGlobalTimeCommands(
    state: MidiStoreState,
    input: ValidatedPreparationInput
): readonly MidiGlobalTimeCommand[] | null {
    if (input.operation.type === 'insert') {
        return [createShiftCommand(input.clipsById, input.operation.atBeat, input.operation.durationBeats)];
    }
    if (input.operation.type === 'delete') {
        return createDeleteCommands(state, input.operation, input.clipsById);
    }
    return createDuplicateCommands(state, input.operation, input.clipsById);
}
