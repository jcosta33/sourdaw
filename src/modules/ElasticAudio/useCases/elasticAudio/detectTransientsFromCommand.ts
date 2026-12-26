import {
    describeAppActionRefusal,
    executeAppAction,
    isAppActionAdmissionRefusal,
    isAppActionConflictError,
} from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readReportedTransientDetectionReason } from './readReportedTransientDetectionReason';
import { ABANDONED_DETECTION_REASON } from './transientDetectionReasons';

/**
 * Detect as a palette command triggers it. It warns about a refusal the way `executeUserAppAction`
 * does, and stays quiet for an abandoned run or a failure the Detect handler already showed.
 */
export async function detectTransientsFromCommand(clipId: string, onCommitted?: () => void): Promise<void> {
    try {
        await executeAppAction(
            { type: 'detectTransients', payload: { clipId } },
            onCommitted ? { onCommitted } : undefined
        );
    } catch (error) {
        if (!isAppActionConflictError(error)) {
            throw error;
        }
        const { reason } = error;
        if (reason === ABANDONED_DETECTION_REASON || readReportedTransientDetectionReason(error) !== null) {
            return;
        }
        // Read before the check: the refusal class adds no member, so the guard narrows the other branch to `never`.
        const handlerReason = isAppActionAdmissionRefusal(error) ? undefined : reason;
        notifyUser(describeAppActionRefusal('detectTransients', handlerReason), 'warning');
    }
}
