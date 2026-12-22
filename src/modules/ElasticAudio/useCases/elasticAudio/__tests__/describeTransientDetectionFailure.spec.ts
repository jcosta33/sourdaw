import { describe, expect, it } from 'vitest';

import { describeTransientDetectionFailure } from '../describeTransientDetectionFailure';
import { REPORTED_DETECTION_LEAD } from '../transientDetectionReasons';

type Failure = Parameters<typeof describeTransientDetectionFailure>[0];

/** One failure per code: a code added to detection and not listed here fails typecheck. */
const FAILURES = {
    cancelled: { code: 'cancelled' },
    'stale-source': { code: 'stale-source' },
    'clip-not-found': { code: 'clip-not-found' },
    'duplicate-clip-id': { code: 'duplicate-clip-id' },
    'clip-not-audio': { code: 'clip-not-audio' },
    'missing-buffer': { code: 'missing-buffer' },
    'invalid-source': { code: 'invalid-source' },
    'source-too-large': {
        code: 'source-too-large',
        sourceSeconds: 700,
        limitSeconds: 600,
        bounce: { offered: true },
    },
    'analysis-timed-out': { code: 'analysis-timed-out' },
    'analysis-failed': { code: 'analysis-failed' },
} satisfies Record<Failure['code'], Failure>;

describe('describeTransientDetectionFailure', () => {
    it.each(Object.values(FAILURES))('marks $code as reported exactly when its reason has the lead', (failure) => {
        const { reported, reason } = describeTransientDetectionFailure(failure);

        expect(reported).toBe(reason.startsWith(REPORTED_DETECTION_LEAD));
    });
});
