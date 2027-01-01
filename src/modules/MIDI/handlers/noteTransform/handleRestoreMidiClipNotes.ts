import { trackStore } from '#/modules/Arrangement/stores';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { isRestoreMidiClipNotesReplayArguments } from '../../transformers/isRestoreMidiClipNotesReplayArguments';
import { classifyMidiReplayProducer } from '../../useCases/midiNoteTransforms/classifyMidiReplayProducer';
import { getRestoreMidiClipNotesStatus } from '../../useCases/midiNoteTransforms/getRestoreMidiClipNotesStatus';
import { projectMidiNotesByClipIdThroughRestores } from '../../useCases/midiNoteTransforms/projectMidiNotesByClipIdThroughRestores';
import { restoreMidiClipNotes } from '../../useCases/midiNoteTransforms/restoreMidiClipNotes';

type RestoreMidiClipNotesAction = Extract<AppAction, { type: 'restoreMidiClipNotes' }>;

function getEarlierRestoreProjection(action: RestoreMidiClipNotesAction, context: HandlerValidationContext) {
    const notesByClipId = projectMidiNotesByClipIdThroughRestores(context.actions.slice(0, context.actionIndex));
    const sourceClipId = action.payload.articulationReplayGuard?.sourceClipId;
    const projection: {
        projectedNotes: ReturnType<typeof projectMidiNotesByClipIdThroughRestores>[string] | undefined;
        projectedNotesBucketPresent: boolean;
        projectedArticulationSourceNotes?: ReturnType<typeof projectMidiNotesByClipIdThroughRestores>[string];
        projectedArticulationSourceNotesPresent?: boolean;
    } = {
        projectedNotes: notesByClipId[action.payload.clipId],
        projectedNotesBucketPresent: Object.hasOwn(notesByClipId, action.payload.clipId),
    };
    if (sourceClipId !== undefined) {
        projection.projectedArticulationSourceNotes = notesByClipId[sourceClipId];
        projection.projectedArticulationSourceNotesPresent = Object.hasOwn(notesByClipId, sourceClipId);
    }
    return projection;
}

function getProjectedNoteTransformReplayTarget(action: RestoreMidiClipNotesAction, context: HandlerValidationContext) {
    const guard = action.payload.noteTransformReplayGuard;
    if (!guard || guard.requiresEditableBaseClip) {
        return undefined;
    }
    const clipProducer = context.actions.slice(0, context.actionIndex).find((candidate) => {
        const producer = classifyMidiReplayProducer(candidate);
        return (
            producer.kind === 'clip' &&
            producer.action.payload.id === action.payload.clipId &&
            producer.action.payload.trackId === guard.trackId &&
            producer.action.payload.type === 'midi' &&
            producer.action.payload.locked !== true
        );
    });
    if (!clipProducer) {
        return undefined;
    }
    const liveTrack = trackStore.value?.tracks.find((track) => track.id === guard.trackId);
    if (liveTrack) {
        return {
            trackId: liveTrack.id,
            trackFrozen: liveTrack.frozen === true,
            clipLocked: false,
        };
    }
    const trackProducer = context.actions.slice(0, context.actionIndex).find((candidate) => {
        const producer = classifyMidiReplayProducer(candidate);
        return (
            producer.kind === 'track' &&
            producer.action.payload.id === guard.trackId &&
            producer.action.payload.kind === 'midi'
        );
    });
    if (!trackProducer) {
        return undefined;
    }
    return {
        trackId: guard.trackId,
        trackFrozen: false,
        clipLocked: false,
    };
}

function getRestoreStatus(action: RestoreMidiClipNotesAction, context?: HandlerValidationContext) {
    if (!context) {
        return getRestoreMidiClipNotesStatus(action.payload);
    }
    return getRestoreMidiClipNotesStatus({
        ...action.payload,
        ...getEarlierRestoreProjection(action, context),
        projectedNoteTransformReplayTarget: getProjectedNoteTransformReplayTarget(action, context),
    });
}

/**
 * MF-03 replay eligibility: an inverse that carries no replay guard states nothing about the state
 * it expects, so re-applying it after divergence would write blind.
 */
function hasReplayGuard(action: RestoreMidiClipNotesAction): boolean {
    return (
        action.payload.articulationReplayGuard !== undefined || action.payload.noteTransformReplayGuard !== undefined
    );
}

export const handleRestoreMidiClipNotes = createHandler<'restoreMidiClipNotes'>({
    execute: (action) => {
        if (!isRestoreMidiClipNotesReplayArguments(action.payload)) {
            return { status: 'conflict' };
        }
        return { status: restoreMidiClipNotes(action.payload) };
    },
    validate: (action, context) =>
        isRestoreMidiClipNotesReplayArguments(action.payload) && getRestoreStatus(action, context) !== 'conflict',
    canReapplyAfterDivergence: (action, context) =>
        hasReplayGuard(action) &&
        isRestoreMidiClipNotesReplayArguments(action.payload) &&
        getRestoreStatus(action, context) !== 'conflict',
    describe: () => ({ label: 'Restore MIDI clip notes' }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    validateSessionActionArguments: isRestoreMidiClipNotesReplayArguments,
    canReportConflict: true,
    undoable: false,
});
