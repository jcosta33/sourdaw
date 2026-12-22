import { type readTransientOnsetSource } from './readTransientOnsetSource';
import { ABANDONED_DETECTION_REASON, REPORTED_DETECTION_LEAD } from './transientDetectionReasons';

type Failure = Extract<Awaited<ReturnType<typeof readTransientOnsetSource>>, { status: 'failed' }>;
/** A source that is too long needs to know whether bouncing the whole track would get under the limit. */
type Bounce =
    | { kind: 'offered' }
    | { kind: 'muted' }
    | { kind: 'fader-zero' }
    | { kind: 'own-track'; longestPartSeconds: number };
type DescribedFailure =
    | { code: Exclude<Failure['code'], 'source-too-large'> }
    | { code: 'source-too-large'; sourceSeconds: number; limitSeconds: number; bounce: Bounce };

type Description = { reported: boolean; reason: string };

function clockTime(seconds: number): string {
    const whole = Math.floor(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function told(rest: string): Description {
    return { reported: true, reason: `${REPORTED_DETECTION_LEAD} ${rest}` };
}

function nextStep(bounce: Bounce): string {
    switch (bounce.kind) {
        case 'offered':
            return 'Bounce the track to a new track, then detect on the bounced clip.';
        case 'muted':
            return "A muted clip can't be bounced: unmute it, then detect again.";
        case 'fader-zero':
            return "The track's fader is at zero, so a bounce can come out silent: raise it, then detect again.";
        case 'own-track':
            return (
                `Put the part you need, no longer than ${clockTime(bounce.longestPartSeconds)}, on its own track, ` +
                'bounce that track to a new track, then detect on the bounced clip.'
            );
        default: {
            const exhaustive: never = bounce;
            throw new Error(`Unsupported bounce offer: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function describeTooLong(failure: Extract<DescribedFailure, { code: 'source-too-large' }>): Description {
    const { sourceSeconds, limitSeconds, bounce } = failure;
    // A source barely over the limit must not read as the same length as the limit.
    const shownSeconds = Math.max(sourceSeconds, Math.floor(limitSeconds) + 1);
    return told(
        `read this clip: its source recording is ${clockTime(shownSeconds)} long and the limit is ` +
            `${clockTime(limitSeconds)}, however short the clip is. ${nextStep(bounce)}`
    );
}

/** What the user is told when detection could not run. */
export function describeTransientDetectionFailure(failure: DescribedFailure): Description {
    switch (failure.code) {
        case 'cancelled':
        case 'stale-source':
            return { reported: false, reason: ABANDONED_DETECTION_REASON };
        case 'clip-not-found':
            return told('run: the clip is no longer in the project.');
        case 'duplicate-clip-id':
            return told('run: the project holds this clip twice. Delete one copy, then detect again.');
        case 'clip-not-audio':
            return told('run: this clip is not an audio clip. Select an audio clip.');
        case 'missing-buffer':
            return told("run: this clip's audio is not loaded. Relink or import the audio file again.");
        case 'invalid-source':
            return told("read this clip's audio. Import the audio file again.");
        case 'source-too-large':
            return describeTooLong(failure);
        case 'analysis-timed-out':
            return told('finish: the analysis took too long. Try again.');
        case 'analysis-failed':
            return told('finish: the audio analysis failed. Try again.');
        default: {
            const exhaustive: never = failure;
            throw new Error(`Unsupported detection failure: ${JSON.stringify(exhaustive)}`);
        }
    }
}
