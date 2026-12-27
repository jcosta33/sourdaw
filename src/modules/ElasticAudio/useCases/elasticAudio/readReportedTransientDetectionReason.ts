import { isAppActionConflictError } from '#/modules/Command/useCases';

import { REPORTED_DETECTION_LEAD } from './transientDetectionReasons';

/** The sentence the Detect handler already showed the user for this rejected dispatch, or null. */
export function readReportedTransientDetectionReason(error: unknown): string | null {
    if (!isAppActionConflictError(error) || !error.reason?.startsWith(REPORTED_DETECTION_LEAD)) {
        return null;
    }
    return error.reason;
}
