const PROVIDER_PLANNING_REJECTED_PREFIX = 'Provider planning rejected: ';
const GENERIC_PLANNING_REJECTION_MESSAGE =
    'The assistant could not complete this request. Try rephrasing or submitting it again.';

export function describePlanningRejection(reason: string): string {
    if (reason.startsWith(PROVIDER_PLANNING_REJECTED_PREFIX)) {
        return GENERIC_PLANNING_REJECTION_MESSAGE;
    }
    return reason;
}
