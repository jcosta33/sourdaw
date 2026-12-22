const COURTESY = 'please|pls|thanks|thank you';
const SPACE = String.raw`[^\S\n]+`;
/**
 * "don't make it louder" at the end of the request, or before a comma that offers no "or" or "nor".
 * Only "louder" counts: the app measures it and no recipe quality carries that name, so a request
 * taken back in other words is never read as a limit.
 */
const LOUDER_LIMIT = new RegExp(
    String.raw`\b(?:do not|don['’ ]?t|never)\s+make\s+it${SPACE}(?:any${SPACE})?louder(?:${SPACE}(?:${COURTESY}))?(?=\s*,(?!\s*(?:or|nor)\b)|\s*(?:[.!]\s*)?$)`,
    'giu'
);
/** Courtesy and joining words, which ask for nothing by themselves. */
const FILLER =
    /\b(?:please|pls|thanks|thank you|and|but|or|also|so|then|ok|okay|hey|hi|just|actually|now|no|oh|yes|well)\b/giu;

/**
 * The request with each such limit blanked, so it is not taken for a withdrawal. It stays as written
 * when it asks for nothing else, or says "loud" or "louder" anywhere else.
 */
export function blankMakeItLimits(prompt: string): string {
    const rest = prompt.replaceAll(LOUDER_LIMIT, (limit) => ' '.repeat(limit.length));
    const asksMore = /\p{L}/u.test(rest.replaceAll(FILLER, ' '));
    const namesLoudness = /\bloud(?:er)?\b/iu.test(rest);
    if (!asksMore || namesLoudness) {
        return prompt;
    }
    return rest;
}
