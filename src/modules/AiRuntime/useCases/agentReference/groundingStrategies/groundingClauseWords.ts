import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { words } from './words';

/** The glyph a masked track name or quotation is read as, one per character. */
export const MASK_GLYPH = PROJECT_REFERENCE_MASK_GLYPH;

const THE_WORD = 'the';
const THAT = 'that';
export const DETERMINER = words([THE_WORD, 'my', 'our', 'this', THAT]);
/** The definite article alone, which a held noun list and a held state open with: "the level", "the same". */
export const THE = words([THE_WORD]);
/** The possessives a continued clause may open with: "and its width". */
export const POSSESSIVE_DETERMINER = words(['its', 'their']);

const KEEP = words(['keep', 'keeping']);
const PRESERVING_VERB = words(['preserve', 'preserving', 'maintain', 'maintaining', 'retain', 'retaining']);
export const KEEP_VERBS = String.raw`(?:${KEEP}|${PRESERVING_VERB})`;

/**
 * The words opening a subordinate clause or a means.
 */
export const SUBORDINATOR = words([
    'by',
    'when',
    'whenever',
    'if',
    'so',
    'so that',
    'to',
    'because',
    'as',
    'while',
    'until',
    'before',
    'after',
    'without',
]);
