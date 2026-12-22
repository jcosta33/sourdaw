export type ChordValueRule = {
    argument: string;
    kind: 'pitch-class' | 'chord-quality' | 'chord-beat' | 'chord-length';
};

const CHORD_VALUE_KINDS: ReadonlySet<string> = new Set<ChordValueRule['kind']>([
    'pitch-class',
    'chord-quality',
    'chord-beat',
    'chord-length',
]);

/** Whether a grounding value rule is one of the chord rules, which `validateChordValue` judges. */
export function isChordValueRule<Rule extends { kind: string }>(rule: Rule): rule is Extract<Rule, ChordValueRule> {
    return CHORD_VALUE_KINDS.has(rule.kind);
}
