/** The phrases a protection names the selection by, and whether each takes any selected object or a track alone. */
export const SELECTION_PHRASES: ReadonlyMap<string, 'any' | 'track'> = new Map([
    ['it', 'any'],
    ['its', 'any'],
    ['this', 'any'],
    ['this one', 'any'],
    ['selected', 'any'],
    ['selected one', 'any'],
    ['current one', 'any'],
    ['this track', 'track'],
    ['this channel', 'track'],
    ['selected track', 'track'],
    ['selected channel', 'track'],
    ['current track', 'track'],
    ['current channel', 'track'],
]);

const SELECTION_PHRASE_SOURCE = `\\b(?:${[...SELECTION_PHRASES.keys()]
    .toSorted((left, right) => right.length - left.length)
    .join('|')})\\b`;

/** Every selection phrase of a text, longest first, which outranks a display name it overlaps. */
export const RESERVED_SELECTION = new RegExp(SELECTION_PHRASE_SOURCE, 'giu');

const SELECTION_PHRASE = new RegExp(SELECTION_PHRASE_SOURCE, 'iu');

/** Whether the text states a selection phrase ("this track", "the selected track", "it"). */
export function statesSelectionPhrase(text: string): boolean {
    return SELECTION_PHRASE.test(text);
}
