import { describeTransientDetectionFailure, type detectTransientsForClip } from '#/modules/ElasticAudio/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createTransientDetectionBounceOffer } from '../../useCases/freezeBounce/createTransientDetectionBounceOffer';

type Outcome = Awaited<ReturnType<typeof detectTransientsForClip>>;
type Failure = Extract<Outcome, { status: 'failed' }>;

function reportTooLongSource(
    clipId: string,
    failure: Extract<Failure, { code: 'source-too-large' }>
): { reason: string; reported: boolean } {
    const offer = createTransientDetectionBounceOffer(clipId);
    const { reason } = describeTransientDetectionFailure({ ...failure, bounce: offer });
    if (offer.kind === 'offered') {
        notifyUser(reason, 'error', offer.action);
        return { reason, reported: true };
    }
    notifyUser(reason, 'error');
    return { reason, reported: true };
}

/**
 * The only place a failed detection is shown to the user. Returns the refusal reason and whether
 * it was already displayed, so callers do not show a second notice.
 */
export function reportTransientDetectionFailure(
    clipId: string,
    failure: Failure
): { reason: string; reported: boolean } {
    if (failure.code === 'source-too-large') {
        return reportTooLongSource(clipId, failure);
    }
    const { reported, reason } = describeTransientDetectionFailure({ code: failure.code });
    if (reported) {
        notifyUser(reason, 'error');
    }
    return { reason, reported };
}
