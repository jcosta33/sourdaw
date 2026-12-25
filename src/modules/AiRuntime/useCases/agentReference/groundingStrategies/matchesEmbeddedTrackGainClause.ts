const EMBEDDED_TRACK_GAIN_PATTERN =
    /\b(?:after|before|while)\s+(?:lowering|raising|turning\s+(?:up|down)|setting|putting)\s+(?:it|them)(?:\s+(?:volume|gain|level|fader))?\s+(?:to|at)\s+[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:%|percentage\s+points?|per[\s-]?cent|pct|d\s?b)/iu;

/**
 * Whether a clause whose leading intent is `setTrackPan` also embeds a track level instruction
 * referring back to the panned track by pronoun ("pan Vocals 20% right after lowering it to 60%").
 */
export function matchesEmbeddedTrackGainClause(
    actionName: string,
    intentActionType: string,
    maskedClause: string
): boolean {
    return (
        actionName === 'setTrackGain' &&
        intentActionType === 'setTrackPan' &&
        EMBEDDED_TRACK_GAIN_PATTERN.test(maskedClause)
    );
}
