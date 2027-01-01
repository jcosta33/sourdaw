import { type AppAction } from '#/utils/handlerContract';

import { type GrooveTemplateState } from '../../models/GrooveTemplateState';

import { projectAssignGrooveTemplate } from './projectAssignGrooveTemplate';

export function projectApplyGroove(
    state: GrooveTemplateState,
    action: Extract<AppAction, { type: 'applyGroove' }>
): GrooveTemplateState {
    return projectAssignGrooveTemplate(state, {
        type: 'assignGrooveTemplate',
        payload: {
            consumerType: 'clip',
            consumerId: action.payload.clipId,
            templateId: action.payload.grooveId,
            amount: action.payload.amount ?? 1,
            expectedAssignment: action.payload.expectedAssignment,
        },
    });
}
