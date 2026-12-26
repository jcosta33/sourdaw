import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { isGrooveTemplateAssignment } from '../../models/GrooveTemplateState';
import { grooveTemplateStore } from '../../stores/grooveTemplateStore';
import { assignGrooveTemplate } from '../../useCases/grooveTemplates/assignGrooveTemplate';
import { canonicalizeGrooveTemplateAssignment } from '../../useCases/grooveTemplates/canonicalizeGrooveTemplateAssignment';
import { describeUnwritableGrooveClip } from '../../useCases/grooveTemplates/describeUnwritableGrooveClip';
import { getGrooveAssignment } from '../../useCases/grooveTemplates/getGrooveAssignment';
import { markGrooveTemplateProjectWrite } from '../../useCases/grooveTemplates/markGrooveTemplateProjectWrite';
import { planGrooveApplication } from '../../useCases/grooveTemplates/planGrooveApplication';
import { getWritableMidiClipReplayGuardForBatch } from '../getWritableMidiClipReplayGuard';

import { findExpectedAssignmentConflict, resolveProjectedGrooveState } from './grooveConflictGuards';
import { isApplyGrooveSessionEntry } from './validateApplyGrooveCommand';

type ApplyGrooveAction = Extract<AppAction, { type: 'applyGroove' }>;

function getAssignmentInput(action: ApplyGrooveAction) {
    return {
        consumerType: 'clip' as const,
        consumerId: action.payload.clipId,
        templateId: action.payload.grooveId,
        amount: action.payload.amount ?? 1,
    };
}

function planInBatch(action: ApplyGrooveAction, context?: HandlerValidationContext) {
    return planGrooveApplication(action.payload, context ? context.actions.slice(0, context.actionIndex) : []);
}

/**
 * Why the target clip cannot take a groove. With a batch context the clip may be one an earlier
 * action creates; without one it is read as the earlier actions of the batch have left it live.
 */
function findTargetClipRefusal(clipId: string, context?: HandlerValidationContext): string | null {
    return getWritableMidiClipReplayGuardForBatch(clipId, context) === null
        ? describeUnwritableGrooveClip(clipId)
        : null;
}

function findExpectedApplyConflict(action: ApplyGrooveAction, context?: HandlerValidationContext): string | null {
    if (action.payload.expectedAssignment === undefined) {
        return null;
    }
    return findExpectedAssignmentConflict(
        {
            ...getAssignmentInput(action),
            expectedAssignment: action.payload.expectedAssignment,
        },
        resolveProjectedGrooveState(context)
    );
}

function findApplicationRefusal(action: ApplyGrooveAction, context?: HandlerValidationContext): string | null {
    return (
        findTargetClipRefusal(action.payload.clipId, context) ??
        findExpectedApplyConflict(action, context) ??
        planInBatch(action, context).refusal
    );
}

export const handleApplyGroove = createHandler<'applyGroove'>({
    validateSessionEntry: isApplyGrooveSessionEntry,
    validate: (action, context) => findApplicationRefusal(action, context) === null,
    validationRefusalReason: findApplicationRefusal,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedAssignment === null || isGrooveTemplateAssignment(action.payload.expectedAssignment),
    isNoop: (action) => {
        if (action.payload.expectedAssignment !== undefined) {
            if (findTargetClipRefusal(action.payload.clipId) !== null) {
                return false;
            }
            if (
                findExpectedAssignmentConflict(
                    { ...getAssignmentInput(action), expectedAssignment: action.payload.expectedAssignment },
                    grooveTemplateStore.value
                ) !== null
            ) {
                return false;
            }
        }
        const expected = canonicalizeGrooveTemplateAssignment(getAssignmentInput(action));
        const current = getGrooveAssignment(getAssignmentInput(action));
        return (
            expected !== null &&
            current?.consumerType === expected.consumerType &&
            current.consumerId === expected.consumerId &&
            current.templateId === expected.templateId &&
            current.amount === expected.amount
        );
    },
    execute: (action, context) => {
        // Batch validation ran before any action did; an earlier one may have removed the clip
        // since, so the clip is read again as it is now. A guarded replay also always rechecks the
        // target clip so a deleted, locked, frozen, or non-MIDI clip is refused instead of creating
        // an orphan assignment. A lone unguarded dispatch keeps its unvalidated path.
        const ranAfterEarlierActions = (context?.actionIndex ?? 0) > 0;
        const shouldCheckTarget = ranAfterEarlierActions || action.payload.expectedAssignment !== undefined;
        const targetRefusal = shouldCheckTarget ? findTargetClipRefusal(action.payload.clipId) : null;
        if (targetRefusal !== null) {
            return { status: 'conflict', reason: targetRefusal };
        }
        const expectedConflict = findExpectedApplyConflict(action);
        if (expectedConflict !== null) {
            return { status: 'conflict', reason: expectedConflict };
        }
        const result = assignGrooveTemplate(getAssignmentInput(action));
        if (!result.ok) {
            throw new Error(`Groove assignment rejected: ${result.error.code}`);
        }
        if (result.status === 'no-write') {
            return { status: 'no-write' };
        }
        return {
            status: 'written',
            afterCommit: markGrooveTemplateProjectWrite,
            afterAmbiguousCommit: markGrooveTemplateProjectWrite,
        };
    },
    describe: (action, context) => {
        // The assignment this application replaces is the one the earlier actions of its batch leave.
        const { assignment, priorAssignment, templateName } = planInBatch(action, context);
        let redoAction: ApplyGrooveAction | undefined;
        if (assignment) {
            redoAction = {
                type: 'applyGroove',
                payload: {
                    ...action.payload,
                    expectedAssignment: priorAssignment,
                },
            };
        }
        return {
            label: `Assign groove "${templateName ?? action.payload.grooveId}"`,
            inverseAction: assignment
                ? {
                      type: 'restoreGrooveAssignment',
                      payload: {
                          consumerType: 'clip',
                          consumerId: assignment.consumerId,
                          assignment: priorAssignment,
                          expectedAssignment: assignment,
                      },
                  }
                : null,
            redoAction,
        };
    },
    canReportConflict: true,
    undoable: true,
});
