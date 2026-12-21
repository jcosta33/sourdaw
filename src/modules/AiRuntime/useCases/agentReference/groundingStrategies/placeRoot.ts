import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import { getChordVocabulary, NUMBER_WORDS } from './chordReaderParts';
import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';

/**
 * A root placed at a point, bare ("G at beat 4") or as a chord phrase ("C major at beat 4"): the root's pitch
 * class, its spelling (the shorthand whole, "Am7") and the position it states. The figure is null when it is no
 * plain number, so no note can account for it.
 */
export type PlacedRoot = {
    pitchClass: number;
    spelling: string;
    unit: 'beat' | 'bar';
    figure: number | null;
    hasNameOrKeyLead: boolean;
};

/** A word directly before the root that makes it a name, a key or a chord that exists ("marker Am7", "the G"). */
const NAME_OR_KEY_LEAD =
    /(?<![\p{L}\p{N}])(?:marker|section|track|clip|bus|scene|in|of|to|the|this|that|these|those|my)\s+$/iu;

const POSITION_FIGURE = new RegExp(
    String.raw`^\s+${CHORD_POSITION_PREPOSITION}\s+(?<unit>beats?|bars?)\s+(?<figure>\d+(?:\.\d+)?|${Object.keys(NUMBER_WORDS).join('|')})(?![\p{L}\p{N}])`,
    'iu'
);

function readPosition(after: string): Pick<PlacedRoot, 'unit' | 'figure'> {
    const groups = POSITION_FIGURE.exec(after)?.groups;
    if (groups?.unit === undefined || groups.figure === undefined) {
        return { unit: 'beat', figure: null };
    }
    return {
        unit: groups.unit.toLowerCase().startsWith('bar') ? 'bar' : 'beat',
        figure: NUMBER_WORDS[groups.figure.toLowerCase()] ?? Number(groups.figure),
    };
}

/** The phrase from the match to `end` as a placed root, when a position directly follows it. */
export function placeRoot(text: string, match: RegExpExecArray, end: number, root: string): PlacedRoot[] {
    const after = text.slice(end);
    if (!getChordVocabularyPatterns().afterRootPosition.test(after)) {
        return [];
    }
    const pitchClass = getChordVocabulary().names.findIndex((spellings) => spellings.includes(root));
    const hasNameOrKeyLead = NAME_OR_KEY_LEAD.test(text.slice(0, match.index));
    return [{ pitchClass, spelling: match[0], hasNameOrKeyLead, ...readPosition(after) }];
}
