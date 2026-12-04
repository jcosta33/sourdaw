export type CancellationCue = {
    index: number;
    text: string;
};

const CORRECTION_CUE = /\b(?:no wait|just kidding|oops)\b/gu;

export function getCancellationCues(text: string): CancellationCue[] {
    const patterns = [
        /\b(?:never mind|on second thought|actually\s*,?\s+no)\b/gu,
        /\b(?:abort|cancel|disregard|scratch|forget|skip)\s+(?:it\b|(?:that|this)\b(?!\s+\p{L})|(?:the|that|this)\s+(?:\p{L}+\s+){0,2}(?:change|command|request)\b)/gu,
        /\bleave\s+(?:(?:it|that|this)\s+)?unchanged\b/gu,
        /\b(?:do not|don['’]t|don t|dont|never|not)\b(?:\s+\p{L}+){0,3}\s+(?:apply|change|do|execute|make)\s+(?:it\b|(?:that|this)\b(?!\s+\p{L})|(?:the|that|this)\s+(?:\p{L}+\s+){0,2}(?:change|command|request)\b)/gu,
    ];
    return patterns.flatMap((pattern) =>
        [...text.matchAll(pattern)].map((match) => ({ index: match.index, text: match[0] }))
    );
}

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
