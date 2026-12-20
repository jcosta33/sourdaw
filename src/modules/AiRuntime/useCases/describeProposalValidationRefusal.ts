import { describeRejectedActions } from './describeRejectedActions';
import { type RejectedAction } from './listRejectedActions';

const BASE_REFUSAL = 'The proposal list failed runtime validation.';

/** The base sentence, followed by every rejected action once the level law named a reason for any of them. */
export function describeProposalValidationRefusal(rejected: readonly RejectedAction[]): string {
    if (rejected.every(({ reason }) => reason === null)) {
        return BASE_REFUSAL;
    }
    return `${BASE_REFUSAL} ${describeRejectedActions(rejected)}.`;
}
