import { withoutTrailingPeriod } from '../transformers/withoutTrailingPeriod';

import { type RejectedAction } from './listRejectedActions';

/** `<type>: <reason>` where the level law names one, else the bare `<type>`, comma-joined. */
export function describeRejectedActions(rejected: readonly RejectedAction[]): string {
    return rejected
        .map(({ type, reason }) => (reason === null ? type : `${type}: ${withoutTrailingPeriod(reason)}`))
        .join(', ');
}
