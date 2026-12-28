import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerExecutionResult, type HandlerValidationContext } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { describeTempoRampRefusal } from '../../errors/TempoRampWriteError';
import { assertTempoWriteBpm } from '../../useCases/assertTempoWriteBpm';
import { markTempoProjectWrite } from '../../useCases/markTempoProjectWrite';
import { setTempo } from '../../useCases/setTempo';
import { getTempoWriteTarget } from '../../useCases/transportQueries/getTempoWriteTarget';

import {
    capturedTempoReplay,
    isTempoEditSessionEntry,
    materializeTempoAudioSources,
    tempoAudioSourcesApply,
    writeTempoEdit,
    tempoPrefixTarget,
} from './tempoAudioSourceEdit';

export const TEMPO_CAPTURE_BLOCKED_REASON = 'Stop Loop Station capture before changing tempo.';

export function refuseTempoCapture(context?: HandlerValidationContext): HandlerExecutionResult {
    if (context?.replaysRecordedHistory && context.executionMode !== 'isolated-preview') {
        notifyUser(TEMPO_CAPTURE_BLOCKED_REASON, 'warning');
    }
    return { status: 'conflict', blocked: true, reason: TEMPO_CAPTURE_BLOCKED_REASON };
}

type SetTempoAction = Extract<AppAction, { type: 'setTempo' }>;

/**
 * Build the action that restores, or re-applies, a tempo write.
 *
 * A bare `setTempo` resolves its destination from the live playhead, so it is
 * position-dependent: replaying one as an inverse re-resolves it against
 * wherever the playhead has moved to since, and rewrites a different tempo
 * event. (Playhead at 0, set 100, seek to a later change, undo — the undo used
 * to write the *later* event, leaving the first one edited and the second one
 * clobbered.) Both the inverse and the redo therefore name the change the
 * original write landed on.
 */
function buildTargetedAction(bpm: number, tempoChangeId: string | null, expectedBpm: number): SetTempoAction {
    return { type: 'setTempo', payload: { bpm, expectedBpm, tempoChangeId } };
}

function executeSetTempo(
    alpha: SetTempoAction,
    context?: HandlerValidationContext,
    isCaptureActive: () => boolean = () => false
): HandlerExecutionResult | void {
    let status: 'written' | 'no-write';
    let commitValidation: HandlerExecutionResult['commitValidation'];
    const target = getTempoWriteTarget({ tempoChangeId: alpha.payload.tempoChangeId });
    if (alpha.payload.expectedBpm !== undefined) {
        const target = getTempoWriteTarget({ tempoChangeId: alpha.payload.tempoChangeId });
        if (target?.writable !== true || target.tempo !== alpha.payload.expectedBpm) {
            return { status: 'conflict' };
        }
    }
    if (target?.writable) {
        assertTempoWriteBpm(alpha.payload.bpm, target.tempoChangeId);
        if (target.tempo !== alpha.payload.bpm && isCaptureActive()) {
            return refuseTempoCapture(context);
        }
        const action = structuredClone(alpha);
        if (!action.payload.audioSourcePromotion) {
            materializeTempoAudioSources(action);
        }
        const replay = capturedTempoReplay(action, 'promote');
        if (!replay) {
            return { status: 'conflict' };
        }
        // Preview prepares its source capture here. Keep that canonical self
        // in the ordered context without replacing a different caller entry.
        let executionContext = context;
        if (context && context.actions[context.actionIndex] === alpha) {
            executionContext = {
                ...context,
                actions: context.actions.map((entry, index) => (index === context.actionIndex ? action : entry)),
            };
        }
        const result = writeTempoEdit(replay.payload, executionContext);
        if (result.status === 'conflict') {
            return { status: 'conflict' };
        }
        commitValidation = result.commitValidation;
        status = 'written';
    } else {
        status = setTempo({ bpm: alpha.payload.bpm, tempoChangeId: alpha.payload.tempoChangeId }).status;
    }
    if (status === 'no-write') {
        // There was nothing to write to — no transport state, or a named
        // change deleted since. Reporting it aborts the transaction and keeps
        // a nothing-happened entry out of the undo stack. A *refused* write
        // inside a ramp throws out of `setTempo` instead, so it reaches the
        // caller rather than vanishing into the same silent abort.
        return { status: 'no-write' };
    }
    return {
        status: 'written',
        commitValidation,
        afterCommit: markTempoProjectWrite,
        afterAmbiguousCommit: markTempoProjectWrite,
    };
}

function findTempoRampRefusal(action: SetTempoAction, context: HandlerValidationContext): string | null {
    return tempoPrefixTarget(action, context)?.writable === false ? describeTempoRampRefusal(action.payload.bpm) : null;
}

export const handleSetTempo = createHandler<'setTempo'>({
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    canReportConflict: true,
    materializeCommandArguments: materializeTempoAudioSources,
    materializeCommandArgumentsAt: 'admission',
    validateSessionEntry: isTempoEditSessionEntry,
    canReapplyAfterDivergence: (action) => action.payload.expectedBpm !== undefined,
    validate: (action, context) => {
        const target = tempoPrefixTarget(action, context);
        const replay = capturedTempoReplay(action, 'promote');
        return (
            target?.writable === true &&
            (action.payload.expectedBpm === undefined || target.tempo === action.payload.expectedBpm) &&
            (context.actionIndex === 0 || replay !== null) &&
            (!action.payload.audioSourcePromotion ||
                (replay !== null && tempoAudioSourcesApply(replay.payload, context)))
        );
    },
    validationRefusalReason: findTempoRampRefusal,
    compensationRefusalReason: findTempoRampRefusal,
    execute: executeSetTempo,
    // Compare against the governing tempo, not `transport.tempo`: with a tempo
    // map the base tempo is inert, so comparing against it would call a real
    // edit a no-op (and treat a real no-op as an edit).
    isNoop: (action) => {
        const target = getTempoWriteTarget({ tempoChangeId: action.payload.tempoChangeId });
        if (target && !target.writable) {
            // The interpolated tempo inside a ramp is a tempo no event holds, so
            // matching it is not "already done" — it is still a refusal. Calling
            // it a no-op returned from `executeAppAction` before `execute` ever
            // ran, hiding the refusal exactly as the old `no-write` did.
            return false;
        }
        return (
            target?.tempo === action.payload.bpm &&
            (action.payload.expectedBpm === undefined || target.tempo === action.payload.expectedBpm)
        );
    },
    describe: (alpha) => {
        const label = `Set tempo to ${alpha.payload.bpm} BPM`;

        const target = getTempoWriteTarget({ tempoChangeId: alpha.payload.tempoChangeId });
        if (!target || !target.writable) {
            // `execute` reports `no-write` for exactly these cases, so no entry
            // reaches the stack. A null inverse must never be paired with a write
            // that lands: `undo` treats null-inverse entries as inert, drops them
            // and keeps scanning, so the next Ctrl+Z would undo an unrelated
            // earlier action while the destroyed tempo stayed destroyed.
            return { label, inverseAction: null };
        }

        const inverseAction = capturedTempoReplay(alpha, 'restore');
        const redoAction = capturedTempoReplay(alpha, 'promote');
        if (inverseAction && redoAction) {
            return { label, inverseAction, redoAction };
        }

        return {
            label,
            inverseAction: buildTargetedAction(target.tempo, target.tempoChangeId, alpha.payload.bpm),
            redoAction: buildTargetedAction(alpha.payload.bpm, target.tempoChangeId, target.tempo),
        };
    },
    undoable: true,
});

export function createSetTempoHandler(isCaptureActive: () => boolean): typeof handleSetTempo {
    return {
        ...handleSetTempo,
        execute: (action, context) => executeSetTempo(action, context, isCaptureActive),
    };
}
