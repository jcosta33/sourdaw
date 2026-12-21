import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import { getChordVocabulary, NUMBER_WORDS } from './chordReaderParts';
import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';

/**
 * A bare root placed at a point ("G at beat 4"): the root's pitch class and the position it states. The figure
 * is null when it is no plain number, so no note can account for it.
 */
export type BareRootPosition = { pitchClass: number; unit: 'beat' | 'bar'; figure: number | null };

const POSITION_FIGURE = new RegExp(
    String.raw`^\s+${CHORD_POSITION_PREPOSITION}\s+(?<unit>beats?|bars?)\s+(?<figure>\d+(?:\.\d+)?|${Object.keys(NUMBER_WORDS).join('|')})(?![\p{L}\p{N}])`,
    'iu'
);

function readPosition(after: string): Pick<BareRootPosition, 'unit' | 'figure'> {
    const groups = POSITION_FIGURE.exec(after)?.groups;
    if (groups?.unit === undefined || groups.figure === undefined) {
        return { unit: 'beat', figure: null };
    }
    return {
        unit: groups.unit.toLowerCase().startsWith('bar') ? 'bar' : 'beat',
        figure: NUMBER_WORDS[groups.figure.toLowerCase()] ?? Number(groups.figure),
    };
}

/** Every bare root at a position in one segment, whatever command its words belong to. */
export function readBareRootPositions(segment: string): BareRootPosition[] {
    const patterns = getChordVocabularyPatterns();
    const { names } = getChordVocabulary();
    return Array.from(segment.matchAll(patterns.bareRoot)).flatMap((root): BareRootPosition[] => {
        const after = segment.slice(root.index + root[0].length);
        if (!patterns.afterRootPosition.test(after)) {
            return [];
        }
        const pitchClass = names.findIndex((spellings) => spellings.includes(root[0]));
        return [{ pitchClass, ...readPosition(after) }];
    });
}
