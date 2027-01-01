import { type parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { type MetricGoalState } from '../metricGoalContractTypes';

type Batch = Parameters<typeof bindMetricGoalsToBatch>[0]['commandBatch'];
type Envelope = Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];

/** Project only a source-bound whole-batch objective onto a selected prepared-stem envelope. */
export function projectPreparedStemSubsetGoalState(
    state: MetricGoalState | null,
    originalBatch: Batch,
    selected: Envelope
): MetricGoalState | null {
    if (state === null || state.binding === null || state.steps.length !== 1) {
        return state;
    }
    const [step] = state.steps;
    if (
        !step ||
        step.stepId !== 'overall' ||
        step.recipePrefixHash !== null ||
        !state.authorities.some((authority) => authority.kind !== 'literal') ||
        state.authorities.some((authority) => authority.goals.some((goal) => goal.stepId !== 'overall'))
    ) {
        return state;
    }
    const rebound = bindMetricGoalsToBatch({ state, commandBatch: originalBatch });
    if (JSON.stringify(rebound.binding) !== JSON.stringify(state.binding) || state.binding.prefixes.length !== 1) {
        return state;
    }
    return {
        ...state,
        steps: [
            {
                ...step,
                commandCount: selected.commands.length,
                operationTypes: selected.commands.map((command) => command.operation),
            },
        ],
    };
}
