import { type RejectedAction } from './listRejectedActions';

/** A level reason is a sentence; the list joins items with a comma, so its closing period goes. */
function withoutTrailingPeriod(reason: string): string {
    return reason.endsWith('.') ? reason.slice(0, -1) : reason;
}

/** `<type>: <reason>` where the level law names one, else the bare `<type>`, comma-joined. */
export function describeRejectedActions(rejected: readonly RejectedAction[]): string {
    return rejected
        .map(({ type, reason }) => (reason === null ? type : `${type}: ${withoutTrailingPeriod(reason)}`))
        .join(', ');
}
