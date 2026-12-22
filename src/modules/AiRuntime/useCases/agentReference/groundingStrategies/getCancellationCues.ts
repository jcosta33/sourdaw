import { type CancellationCue } from './cancellationCue';
import { readNegatedMakeIt } from './readNegatedMakeIt';

/** The phrases that withdraw the request: every one but a limit beside it. `text` is lowercased. */
export function getCancellationCues(text: string): CancellationCue[] {
    const phrases = getCancellationPhrases(text);
    const { limitIndexes } = readNegatedMakeIt(text, phrases);
    return phrases.filter((phrase) => !limitIndexes.has(phrase.index));
}

/** Every phrase that can withdraw a request, a "don't make it louder" limit among them. */
export function getCancellationPhrases(text: string): CancellationCue[] {
    const patterns = [
        /\b(?:never mind|on second thought|actually\s*,?\s+no)\b/gu,
        /\b(?:abort|cancel|disregard|scratch|forget|skip)\s+(?:it\b|(?:that|this)\b(?!\s+(?!(?:please|thanks|thank\s+you)\b)\p{L})|(?:the|that|this)\s+(?:\p{L}+\s+){0,2}(?:change|command|request)\b)/gu,
        /\bleave\s+(?:(?:it|that|this)\s+)?unchanged\b/gu,
        /\b(?:do not|don['’]t|don t|dont|never|not)\b(?:\s+\p{L}+){0,3}\s+(?:apply|change|do|execute|make)\s+(?:it\b|(?:that|this)\b(?!\s+(?!(?:please|thanks|thank\s+you)\b)\p{L})|(?:the|that|this)\s+(?:\p{L}+\s+){0,2}(?:change|command|request)\b)/gu,
    ];
    return patterns.flatMap((pattern) =>
        [...text.matchAll(pattern)].map((match) => ({ index: match.index, text: match[0] }))
    );
}
