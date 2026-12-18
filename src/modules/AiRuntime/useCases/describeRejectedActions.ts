import { type RejectedAction } from './listRejectedActions';
import { withoutTrailingPeriod } from './withoutTrailingPeriod';

/** `<type>: <reason>` where the level law names one, else the bare `<type>`, comma-joined. */
export function describeRejectedActions(rejected: readonly RejectedAction[]): string {
    return rejected
        .map(({ type, reason }) => (reason === null ? type : `${type}: ${withoutTrailingPeriod(reason)}`))
        .join(', ');
}
