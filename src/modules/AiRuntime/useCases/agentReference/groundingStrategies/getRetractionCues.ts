import { getCancellationCues, type CancellationCue } from './getCancellationCues';

const CORRECTION_CUE = /\b(?:no wait|just kidding|oops)\b/gu;

/**
 * The cancellation cues, and the words that take back or correct what came before without naming it ("no
 * wait", "just kidding", "oops"). A clause holding one may withdraw the change before it, so a reader of a
 * clause that must not be dropped asks; the correction words stay out of the cues that cancel an action,
 * since "turn up a little, no wait, turn down" replaces a change rather than withdrawing every one.
 */
export function getRetractionCues(text: string): CancellationCue[] {
    return [
        ...getCancellationCues(text),
        ...Array.from(text.matchAll(CORRECTION_CUE), (match) => ({ index: match.index, text: match[0] })),
    ];
}
