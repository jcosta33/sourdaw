import { describe, expect, it } from 'vitest';

import { describeTransientDetectionFailure } from '../describeTransientDetectionFailure';
import { REPORTED_DETECTION_LEAD } from '../transientDetectionReasons';

type Failure = Parameters<typeof describeTransientDetectionFailure>[0];

const ABANDONED = 'Transient detection was cancelled or its source changed';

/** One failure per code: a code added to detection and not listed here fails typecheck. */
const CASES = {
    cancelled: { failure: { code: 'cancelled' }, sentence: ABANDONED },
    'stale-source': { failure: { code: 'stale-source' }, sentence: ABANDONED },
    'clip-not-found': {
        failure: { code: 'clip-not-found' },
        sentence: "Transient detection can't run: the clip is no longer in the project.",
    },
    'duplicate-clip-id': {
        failure: { code: 'duplicate-clip-id' },
        sentence:
            "Transient detection can't run: the project holds this clip twice. Delete one copy, then detect again.",
    },
    'clip-not-audio': {
        failure: { code: 'clip-not-audio' },
        sentence: "Transient detection can't run: this clip is not an audio clip. Select an audio clip.",
    },
    'missing-buffer': {
        failure: { code: 'missing-buffer' },
        sentence:
            "Transient detection can't run: this clip's audio is not loaded. Relink or import the audio file again.",
    },
    'invalid-source': {
        failure: { code: 'invalid-source' },
        sentence: "Transient detection can't read this clip's audio. Import the audio file again.",
    },
    'source-too-large': {
        failure: { code: 'source-too-large', sourceSeconds: 700, limitSeconds: 600, bounce: { kind: 'offered' } },
        sentence:
            "Transient detection can't read this clip: its source recording is 11:40 long and the limit is 10:00, " +
            'however short the clip is. Bounce the track to a new track, then detect on the bounced clip.',
    },
    'analysis-timed-out': {
        failure: { code: 'analysis-timed-out' },
        sentence: "Transient detection can't finish: the analysis took too long. Try again.",
    },
    'analysis-failed': {
        failure: { code: 'analysis-failed' },
        sentence: "Transient detection can't finish: the audio analysis failed. Try again.",
    },
} satisfies Record<Failure['code'], { failure: Failure; sentence: string }>;

describe('describeTransientDetectionFailure', () => {
    it.each(Object.entries(CASES))('words %s for the user', (_code, { failure, sentence }) => {
        expect(describeTransientDetectionFailure(failure).reason).toBe(sentence);
    });

    // `cancelled` is also the English word for what happened, and nobody is told that reason.
    it.each(Object.entries(CASES).filter(([code]) => code !== 'cancelled'))(
        'keeps the code %s out of its sentence',
        (code, { failure }) => {
            expect(describeTransientDetectionFailure(failure).reason).not.toContain(code);
        }
    );

    it.each(Object.values(CASES))(
        'marks a failure as reported exactly when its reason has the lead: $sentence',
        ({ failure }) => {
            const { reported, reason } = describeTransientDetectionFailure(failure);

            expect(reported).toBe(reason.startsWith(REPORTED_DETECTION_LEAD));
        }
    );

    it.each([
        { sourceSeconds: 600.2, limitSeconds: 600, shown: '10:01 long and the limit is 10:00' },
        { sourceSeconds: 136.5, limitSeconds: 136.05, shown: '2:17 long and the limit is 2:16' },
    ])('never shows a source barely over the limit as long as the limit: $shown', (input) => {
        const { sourceSeconds, limitSeconds, shown } = input;

        const { reason } = describeTransientDetectionFailure({
            code: 'source-too-large',
            sourceSeconds,
            limitSeconds,
            bounce: { kind: 'muted' },
        });

        expect(reason).toBe(
            `Transient detection can't read this clip: its source recording is ${shown}, ` +
                "however short the clip is. A muted clip can't be bounced: unmute it, then detect again."
        );
    });
});
