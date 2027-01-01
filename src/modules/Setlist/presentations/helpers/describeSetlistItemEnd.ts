import { decideSetlistItemEnd } from '../../useCases/setlist/decideSetlistItemEnd';

/** Asks in the order playback does when a song's time is up, so the sentence cannot promise something else. */
export const describeSetlistItemEnd = (input: Parameters<typeof decideSetlistItemEnd>[0]): string => {
    const outcome = decideSetlistItemEnd(input);

    switch (outcome.kind) {
        case 'play-on':
            return 'Plays on';
        case 'past-end':
            return 'Past its end';
        case 'loops':
            return 'Loops';
        case 'stop':
            return 'Stops at the end';
        case 'advance':
            return outcome.gapSeconds <= 0 ? 'Goes on at once' : `Goes on after ${outcome.gapSeconds} s`;
        default: {
            const exhaustive: never = outcome;
            throw new Error(`Unsupported setlist item end outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
};
