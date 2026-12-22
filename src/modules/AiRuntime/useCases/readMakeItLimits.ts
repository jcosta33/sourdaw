const SOFTENERS = 'too|so|overly|that|very|less';
const DEGREE_WORDS = `any|more|${SOFTENERS}`;
const COURTESY = 'please|pls|thanks|thank you';
/** Words that name no quality, so "don't make it now" or "don't make it so" still withdraws the request. */
const NOT_A_QUALITY = `${DEGREE_WORDS}|${COURTESY}|just|quite|right|actually|ever|now|yet|then|again|anymore|today|tonight|tomorrow|later|soon|happen|here|there|either|instead|though|and|or|but|no|not|thank|cheers|ok|okay|sorry`;
const WORD = String.raw`(?!(?:${NOT_A_QUALITY})(?![\p{L}-]))\p{L}+(?:-\p{L}+)*`;
const SPACE = String.raw`[^\S\n]+`;
/** The end of the text, punctuation, or "but", "then" or "and" with more text after it. */
const CLAUSE_END = String.raw`(?=[^\S\n]*(?:$|[.!?,;:()[\]\n—–])|${SPACE}(?:-\s|(?:but|then|and)\s+\S))`;
/** Only "don't make it <one word, or words joined by 'or' or 'and'>" that ends its clause. */
const NEGATED_MAKE_IT = new RegExp(
    String.raw`\b(?:do not|don['’ ]?t|never)\s+make\s+it\b${SPACE}(?:(?:sound|feel)${SPACE})?(?!any${SPACE}longer\b)(?<degrees>(?:(?:${DEGREE_WORDS})${SPACE})*)(?<words>${WORD}(?:${SPACE}(?:or|and)${SPACE}${WORD})*)(?:${SPACE}(?:${COURTESY}))?${CLAUSE_END}`,
    'giu'
);
/** Courtesy and joining words, which ask for nothing by themselves. */
const FILLER =
    /\b(?:please|pls|thanks|thank you|and|but|or|also|so|then|ok|okay|hey|hi|just|actually|now|no|oh|yes|well)\b/giu;
/** "don't make it too warm" limits how far, and "less warm" keeps the quality: neither refuses it. */
const SOFTENED = new RegExp(String.raw`\b(?:${SOFTENERS})\b`, 'iu');

/**
 * Reads each "don't make it <quality>" as a limit beside the request. `groundingPrompt` blanks those
 * limits, so they are not taken for a withdrawal, unless the request asks for nothing else.
 */
export function readMakeItLimits(prompt: string) {
    const limits = [...prompt.matchAll(NEGATED_MAKE_IT)];
    const rest = prompt.replaceAll(NEGATED_MAKE_IT, (clause) => ' '.repeat(clause.length));
    const asksMore = /\p{L}/u.test(rest.replaceAll(FILLER, ' '));
    const refused = new Set(
        limits
            .filter(({ groups }) => !SOFTENED.test(groups?.degrees ?? ''))
            .flatMap(({ groups }) => (groups?.words ?? '').toLowerCase().split(/\s+(?:or|and)\s+/u))
    );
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
