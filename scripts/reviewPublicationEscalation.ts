import { bundleReplaysRecordedPublication } from './reviewPublicationBinding.ts';
import {
    countReviewerRequestChangesRoundsInHistory,
    reviewRoundFreezeFlag,
    warnReviewRoundsAtThreshold,
} from './reviewRoundEscalation.ts';
import type { PublishReviewPort } from './publishReview.ts';

export function warnReviewRoundPublicationEscalation(input: {
    number: number;
    head: string;
    bundle: string;
    port: PublishReviewPort;
    roundBundle?: string;
}): void {
    if (bundleReplaysRecordedPublication(input.bundle, input.port, input.roundBundle)) {
        return;
    }
    const reviews = input.port.publicReviews;
    const comments = input.port.publicReviewComments;
    if (reviews === undefined || comments === undefined) {
        input.port.log(reviewRoundFreezeFlag(input.number, 'unreadable'));
        return;
    }
    let publicReviews: ReturnType<typeof reviews>;
    let publicComments: ReturnType<typeof comments>;
    try {
        publicReviews = reviews(input.number);
        publicComments = comments(input.number);
    } catch {
        input.port.log(reviewRoundFreezeFlag(input.number, 'unreadable'));
        return;
    }
    const observedCount = countReviewerRequestChangesRoundsInHistory(
        input.number,
        { state: 'OPEN', head: input.head },
        publicReviews,
        publicComments
    );
    warnReviewRoundsAtThreshold(input.number, observedCount, input.port.log);
}
