/** A word that declines, withholds or replaces the request it stands right before. */
const NEGATION_AT_END =
    /(?:^|[\s,;:])(?:no|not|never|cannot|can't|cant|won't|wont|shouldn't|shouldnt|mustn't|stop|avoid|without|instead|don't|dont|doesn't|didn't)\s*$/iu;

/** Words that may stand between a negation and the verb it negates without saying anything of their own. */
const FILLER_AT_END =
    /(?:^|[\s,;:])(?:please|kindly|just|really|actually|ever|now|then|also|you|i|we|to|need|needs|want|wanna|have|has|should|must|can|could|would|will|shall|let's|let|us|me|a|an|some|any|new|another|one|more|extra)\s*$/iu;

const TRAILING_SEPARATORS = /[\s,;:]+$/u;

/**
 * Whether the words before a chord request negate it. A negation counts only when it stands directly
 * before the request's verb, with nothing but filler words between: "don't just add" negates, "don't mute
 * Bass and add" and "without delay add" do not.
 */
export function isNegatedBefore(prefix: string): boolean {
    let text = prefix.replaceAll('’', "'").replace(TRAILING_SEPARATORS, '');
    for (let match = FILLER_AT_END.exec(text); match !== null; match = FILLER_AT_END.exec(text)) {
        text = text.slice(0, match.index).replace(TRAILING_SEPARATORS, '');
    }
    return NEGATION_AT_END.test(text);
}
