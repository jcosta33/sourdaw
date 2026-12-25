import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

const EMBEDDED_TRACK_GAIN_PATTERN = new RegExp(
    String.raw`\b(?:after|before|while)\s+(?:lowering|raising|turning\s+(?:up|down)|setting|putting)\s+(?:it|them|the\s+${PROJECT_REFERENCE_MASK_GLYPH}+|${PROJECT_REFERENCE_MASK_GLYPH}+)(?:\s+(?:volume|gain|level|fader))?\s+(?:to|at)\s+[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?:%|percentage\s+points?|per[\s-]?cent|pct|d\s?b)`,
    'iu'
);

/**
 * Whether a clause whose leading intent is `setTrackPan` also embeds a track level instruction
 * such as "pan Vocals 20% right after lowering it to 60%".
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
