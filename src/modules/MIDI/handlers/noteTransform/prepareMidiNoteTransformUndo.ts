import {
    type HandlerDescribeResult,
    type HandlerNoopContext,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';
import { getMidiClipNotesSnapshot } from '../../useCases/midiNoteTransforms/getMidiClipNotesSnapshot';
import { projectMidiNotesByClipIdThroughRestores } from '../../useCases/midiNoteTransforms/projectMidiNotesByClipIdThroughRestores';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

type PrepareMidiNoteTransformUndoInput = {
    clipId: string;
    label: string;
    transform: (notes: readonly MidiNote[]) => MidiNote[];
    /** When given with batch prefix fields, the notes are read as the batch's earlier actions leave them. */
    context?: HandlerValidationContext | HandlerNoopContext;
    expectedGridOriginBeat?: number;
};

type PrepareMidiNoteTransformUndoOutput = {
    description: HandlerDescribeResult;
    isNoop: boolean;
};

function hasBatchPrefixContext(
    context: HandlerValidationContext | HandlerNoopContext | undefined
): context is HandlerValidationContext {
    return context?.actions !== undefined && context.actionIndex !== undefined;
}

function readProjectedNotes(clipId: string, context: HandlerValidationContext): MidiNote[] | null {
    const projected = projectMidiNotesByClipIdThroughRestores(context.actions.slice(0, context.actionIndex));
    return projected[clipId] ?? null;
}

export function prepareMidiNoteTransformUndo({
    clipId,
    label,
    transform,
    context,
    expectedGridOriginBeat,
}: PrepareMidiNoteTransformUndoInput): PrepareMidiNoteTransformUndoOutput {
    const batchContext = hasBatchPrefixContext(context) ? context : undefined;
    const notes = batchContext ? readProjectedNotes(clipId, batchContext) : getMidiClipNotesSnapshot(clipId);
    if (!notes || notes.length === 0) {
        return { description: { label }, isNoop: true };
    }

    const expectedNotes = transform(notes);
    if (midiNotesEqual(notes, expectedNotes)) {
        return { description: { label }, isNoop: true };
    }
    const baseGuard = getWritableMidiClipReplayGuardForBatch(clipId, batchContext);
    if (!baseGuard) {
        return { description: { label }, isNoop: false };
    }
    const noteTransformReplayGuard: {
        trackId: string;
        expectedTrackFrozen: false;
        expectedClipLocked: false;
        expectedGridOriginBeat?: number;
    } = { ...baseGuard };
    if (
        expectedGridOriginBeat !== undefined &&
        Number.isFinite(expectedGridOriginBeat) &&
        expectedGridOriginBeat !== 0
    ) {
        noteTransformReplayGuard.expectedGridOriginBeat = expectedGridOriginBeat;
    }

    return {
        description: {
            label,
            inverseAction: {
                type: 'restoreMidiClipNotes',
                payload: { clipId, notes, expectedNotes, noteTransformReplayGuard },
            },
            redoAction: {
                type: 'restoreMidiClipNotes',
                payload: { clipId, notes: expectedNotes, expectedNotes: notes, noteTransformReplayGuard },
            },
        },
        isNoop: false,
    };
}
