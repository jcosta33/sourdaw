import { describeTransientDetectionFailure, type detectTransientsForClip } from '#/modules/ElasticAudio/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { createTransientDetectionBounceOffer } from '../../useCases/freezeBounce/createTransientDetectionBounceOffer';

type Outcome = Awaited<ReturnType<typeof detectTransientsForClip>>;
type Failure = Extract<Outcome, { status: 'failed' }>;

function reportTooLongSource(clipId: string, failure: Extract<Failure, { code: 'source-too-large' }>): string {
    const offer = createTransientDetectionBounceOffer(clipId);
    const { reason } = describeTransientDetectionFailure({ ...failure, bounce: offer });
    if (offer.kind === 'offered') {
        notifyUser(reason, 'error', offer.action);
        return reason;
    }
    notifyUser(reason, 'error');
    return reason;
}

/**
 * The only place a failed detection is shown to the user. Returns the reason the command is refused
 * with, so that no caller shows a second notice.
 */
export function reportTransientDetectionFailure(clipId: string, failure: Failure): string {
    if (failure.code === 'source-too-large') {
        return reportTooLongSource(clipId, failure);
    }
    const { reported, reason } = describeTransientDetectionFailure({ code: failure.code });
    if (reported) {
        notifyUser(reason, 'error');
    }
    return reason;
}
