import { type GlutenPatch, type GlutenTopology } from '../../models/GlutenPatch';
import { glutenCardNotice, glutenControlGate, type GlutenControlGate } from '../../models/GlutenTopologyGating';

/**
 * The printed label of each Character-card control, so a card notice can name
 * the ones it is reporting on.
 *
 * Keyed by the same patch keys `GLUTEN_TOPOLOGY_OWNED_CONTROLS` lists, and
 * asserted total against it in `glutenTopologyControlGating.spec.tsx` — a
 * control added to a Character block without a label here would drop silently
 * out of the notice.
 */
export const CHARACTER_CONTROL_LABELS: Partial<Record<keyof GlutenPatch, string>> = {
    vcaCharacter: 'Color',
    vcaType: 'VCA type',
    feedForward: 'Feedback / Feed forward',
    limitMode: 'Compress / Limit',
    inputGain: 'Input',
    outputGain: 'Output',
    xfmrDrive: 'Xfmr',
    jfetK3: 'Odd',
    xfmrK2: 'Even',
    allButtons: 'All buttons',
    recovery: 'Recovery',
};

/**
 * Whether anything now processing audio can hear this parameter.
 *
 * Every gated control on the panel asks, and the answer comes from
 * `GLUTEN_TOPOLOGY_GAPS` — one table, measured against the crate by
 * `crates/daw-dsp/tests/gluten_topology_param_reach.rs` and welded to the
 * Rust `set_param` arms by `glutenTopologyGating.spec.ts`. Nothing here
 * enumerates which controls are dead: the day a gap is closed in Rust its
 * row is deleted (the weld reds until it is) and the control comes back
 * with no edit to this file.
 */
export function gateFor(patch: GlutenPatch, paramKey: keyof GlutenPatch, controlLabel: string): GlutenControlGate {
    return glutenControlGate({ patch, paramKey, controlLabel });
}

/**
 * Every topology whose Character controls are worth showing.
 *
 * The Character card used to render only `patch.topology`, which is a
 * stricter rule than the DSP's: `GlutenEngine` owns all four topology
 * structs and Stage two runs the second one on the first's output, so a
 * diode in stage two reads `recovery` — its *only* release control — and a
 * FET in stage two reads `input_gain`, measured at `4.18e-2` and `7.40e-1`
 * in `a_stage_two_topology_hears_its_own_character_controls`. Both were off
 * screen with no way to reach them, while the shared controls directly
 * above resolved against both stages correctly.
 *
 * Keyed on the *named* Stage-two topology rather than on
 * `glutenBlendStage`, which additionally requires `blendAmount > 0.001`.
 * Keying it on engagement mounted and unmounted four controls and the
 * card's scroll height as the user dragged the Stage 2 knob across the
 * threshold — a layout shift caused by a gesture still in progress, which
 * is the sharpest possible version of what disable-in-place exists to
 * prevent. The block stays; its controls gate `overridden` while Stage 2 is
 * at 0%.
 */
export function characterStagesFor(patch: GlutenPatch): GlutenTopology[] {
    const characterStages: GlutenTopology[] = [patch.topology];
    if (patch.blendTopology !== patch.topology) {
        characterStages.push(patch.blendTopology);
    }
    return characterStages;
}

/**
 * One visible line per card, naming that card's refused controls and how to
 * get them back.
 *
 * `title` is the only channel a disabled control had, and it has no
 * keyboard trigger and no touch trigger — so a sighted keyboard user could
 * not read an explanation a screen-reader user hears in full. The gates are
 * resolved twice, here and at the control, which is free: resolution is a
 * pure table lookup.
 */
export function cardNotice(
    patch: GlutenPatch,
    entries: readonly (readonly [keyof GlutenPatch, string])[]
): string | null {
    return glutenCardNotice({
        labels: entries.map(([, label]) => label),
        gates: entries.map(([paramKey, label]) => gateFor(patch, paramKey, label)),
    });
}
