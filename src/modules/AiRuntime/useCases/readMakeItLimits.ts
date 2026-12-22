import { PREDICATE_ADJECTIVES } from './agentReference/findNamedRoleFamilies';

/** Only known quality words count, since any other word ("nevermind", "anyway") may withdraw the request. */
const QUALITY = [...PREDICATE_ADJECTIVES].join('|');
const COURTESY = 'please|pls|thanks|thank you';
const SPACE = String.raw`[^\S\n]+`;
/** "don't make it <quality>" followed by a comma or the end of the request. */
const NEGATED_MAKE_IT = new RegExp(
    String.raw`\b(?:do not|don['’ ]?t|never)\s+make\s+it${SPACE}(?:any${SPACE})?(?<word>${QUALITY})(?:${SPACE}(?:${COURTESY}))?(?=\s*,|\s*(?:[.!]\s*)?$)`,
    'giu'
);
/** Courtesy and joining words, which ask for nothing by themselves. */
const FILLER =
    /\b(?:please|pls|thanks|thank you|and|but|or|also|so|then|ok|okay|hey|hi|just|actually|now|no|oh|yes|well)\b/giu;

/**
 * Reads each "don't make it <quality>" as a limit beside the request. `groundingPrompt` blanks those
 * limits, so they are not taken for a withdrawal, unless the request asks for nothing else.
 */
export function readMakeItLimits(prompt: string) {
    const limits = [...prompt.matchAll(NEGATED_MAKE_IT)];
    const rest = prompt.replaceAll(NEGATED_MAKE_IT, (clause) => ' '.repeat(clause.length));
    const asksMore = /\p{L}/u.test(rest.replaceAll(FILLER, ' '));
    const refused = new Set(limits.map(({ groups }) => (groups?.word ?? '').toLowerCase()));
    return {
        groundingPrompt: asksMore ? rest : prompt,
        asksOnlyForLimits: limits.length > 0 && !asksMore,
        /** Whether a limit names this quality, plain or comparative ("warm", "warmer", "punchier"). */
        refusesQuality: (quality: string): boolean =>
            [quality, `${quality.replace(/e$/u, '')}er`, quality.replace(/y$/u, 'ier')].some((form) =>
                refused.has(form)
            ),
    };
}
