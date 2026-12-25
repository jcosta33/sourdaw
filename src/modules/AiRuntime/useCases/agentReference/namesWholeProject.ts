import { CLAUSE_BOUNDARY, PREDICATE_ADJECTIVES } from './findNamedRoleFamilies';
import { normalizeAgentReferenceText } from './normalizeAgentReferenceText';
import { WHOLE_PROJECT_NOUNS, WHOLE_QUALIFIERS } from './wholeProjectWords';

// All words here are normalized ones, so "let's" reads "let s".
const OPENING = 'please|can you|could you|would you|can we|could we|let s|just|now|also';
const WHOLE = `(?:(?:the|this|my|our|your|that) )?(?:(?:${WHOLE_QUALIFIERS.join('|')}) )?(?:${WHOLE_PROJECT_NOUNS.join('|')})`;
const DEGREE = 'a bit|a little|a lot|slightly|somewhat|much|even|really|very|way|far';
/**
 * Words that say no sound: ordinary values of a device's mix control ("make the mix wetter" may turn
 * one up), and a time.
 */
const NOT_A_SOUND = 'wet|wetter|dry|drier|higher|lower|full|fuller|earlier';
const HOW = `(?:(?:more|less) \\S+|${[...PREDICATE_ADJECTIVES].join('|')}|\\S*ier)`;
/** One word saying how something changes: "warmer", "airier", "less muddy". */
const CHANGE = `(?!(?:(?:more|less) )?(?:${NOT_A_SOUND})(?: |$))${HOW}(?= |$)`;

/** "make the mix sound a bit more open": the opening, what changes, and how. */
const WHOLE_CHANGE = new RegExp(
    `^(?:(?:${OPENING}) )*make ${WHOLE} (?:(?:sound|feel) )?(?:(?:${DEGREE}) )*${CHANGE}`,
    'u'
);
/** A limit on the change: "don't make it louder", "without making it too muddy". */
const LIMIT = `(?:(?:don t|do not|dont|never) make it|without making it) (?:(?:sound|feel) )?(?:(?:any|too|${DEGREE}) )*${CHANGE}`;
/** All that may follow: further changes, limits, degrees, joiners, courtesy and the filler for a masked name. */
const NOTHING_ELSE = new RegExp(
    `^(?:(?:${LIMIT}|${CHANGE}|${DEGREE}|and|but|please|thanks|thank you|ǂ+)(?: |$))*$`,
    'u'
);

/**
 * Whether the request asks to change the whole mix, song or project. One certain form counts: the
 * request opens with "make", the whole project and how it changes, and says nothing else after that
 * beyond what `NOTHING_ELSE` allows, a "don't make it <change>" limit among it. Every other wording
 * stays on the selection. The caller masks what must not count first: quoted text and project names,
 * leaving a visible filler, then created objects and protection clauses, leaving blanks.
 */
export function namesWholeProject(text: string): boolean {
    const clauses = text.split(CLAUSE_BOUNDARY).map((clause) => normalizeAgentReferenceText(clause));
    const [opening = '', ...later] = clauses.filter((clause) => clause !== '');
    const change = WHOLE_CHANGE.exec(opening);
    if (change === null) {
        return false;
    }
    const after = [opening.slice(change[0].length).trim(), ...later].filter((words) => words !== '');
    return NOTHING_ELSE.test(after.join(' '));
}
