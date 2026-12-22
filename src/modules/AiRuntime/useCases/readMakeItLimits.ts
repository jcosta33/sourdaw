/** A clause ends at punctuation, "but", "then", or an "and" that joins more than one closing word. */
const CLAUSE_END = String.raw`[.!?,;:()[\]\n—–]|\s-\s|\bbut\b|\bthen\b|\band\b(?!\s+[\p{L}-]+\s*(?:[.!?,;]|$))`;
const NEGATED_MAKE_IT = new RegExp(
    String.raw`\b(?:do not|don['’ ]?t|never|not)(?:\s+\p{L}+){0,3}?\s+make\s+it\b((?:(?!${CLAUSE_END}).)*)`,
    'giu'
);
/** Nothing, or only function words, so "make it" is left without a complement. */
const NO_COMPLEMENT =
    /^(?:(?:so|just|right|quite|actually|ever|too|that|any (?:more|longer))\b\s*)*(?:$|(?:please|pls|thanks|thank|cheers|ok|okay|sorry|now|yet|then|again|anymore|today|tonight|tomorrow|later|soon|happen|here|there|after|before|at|in|on|by|for|from|to|into|onto|of|with|without|over|under|during|through|like|as|and|or|nor|but|because|cause|since|if|unless|until|till|when|while|whilst|though|although|either|instead)\b)/iu;
/** Courtesy and joining words, which ask for nothing by themselves. */
const FILLER =
    /\b(?:please|pls|thanks|thank you|and|but|or|also|so|then|ok|okay|hey|hi|just|actually|now|no|oh|yes|well)\b/giu;
/** "don't make it too warm" limits how far, and "less warm" keeps the quality: neither refuses it. */
const DEGREE = /\b(?:too|so|overly|that|very|less)\b/iu;

/**
 * Reads each "don't make it <complement>" as a limit beside the request. `groundingPrompt` blanks those
 * limits, so they are not taken for a withdrawal, unless the request asks for nothing else.
 */
export function readMakeItLimits(prompt: string) {
    const limits = [...prompt.matchAll(NEGATED_MAKE_IT)].flatMap((match) => {
        const complement = (match[1] ?? '').trim();
        return NO_COMPLEMENT.test(complement) ? [] : [{ clause: match[0], index: match.index, complement }];
    });
    let rest = prompt;
    for (const { clause, index } of limits) {
        rest = rest.slice(0, index) + ' '.repeat(clause.length) + rest.slice(index + clause.length);
    }
    const asksMore = /\p{L}/u.test(rest.replaceAll(FILLER, ' '));
    const refused = new Set(
        limits
            .filter(({ complement }) => !DEGREE.test(complement))
            .flatMap(({ complement }) => complement.toLowerCase().split(/[^\p{L}-]+/u))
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
