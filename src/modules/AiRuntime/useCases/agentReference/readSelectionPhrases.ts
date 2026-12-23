import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { TRACK_KIND_NOUNS, protectionObjectForms, type Token } from './protectionObjectForms';

const { isControl } = protectionObjectForms;

/** The phrases that point at the selection, with whether they name a track or any selected object. */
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
    // The app selects one track, so a plural phrase binds that one track.
    ['selected tracks', 'track'],
    ['selected channels', 'track'],
    ['selected ones', 'any'],
]);

/** Every selection phrase, longest first, so an unquoted phrase takes priority over a display name. */
export const RESERVED_SELECTION = new RegExp(
    `\\b(?:${[...SELECTION_PHRASES.keys()].toSorted((left, right) => right.length - left.length).join('|')})\\b`,
    'giu'
);

/** Whether every token belongs to one track owner and its controls, or to a control waiting for its owner. */
export function fullyStatesTrackMember(tokens: readonly Token[]): boolean {
    const words = tokens
        .map((token) => token.lower)
        .filter((word) => word !== 'the' && word !== 'my' && word !== 'your' && word !== 'our');
    function owner(parts: readonly string[]): boolean {
        const [first, ...rest] = parts;
        return (
            SELECTION_PHRASES.has(parts.join(' ')) ||
            (first !== undefined &&
                first.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
                rest.every((word) => TRACK_KIND_NOUNS.has(word)))
        );
    }
    const ofIndex = words.findIndex((word) => word === 'of' || word === 'on');
    if (ofIndex >= 0) {
        return ofIndex > 0 && words.slice(0, ofIndex).every(isControl) && owner(words.slice(ofIndex + 1));
    }
    const trailingControl = words.findLastIndex((word) => !isControl(word));
    return words.length > 0 && (words.every(isControl) || owner(words.slice(0, trailingControl + 1)));
}
