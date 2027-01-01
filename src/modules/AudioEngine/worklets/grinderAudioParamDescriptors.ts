import {
    MAX_GRINDER_TIMED_PARAMETER_TICKET,
    getGrinderTimedParameterName,
} from '../models/GrinderTimedParameterControl';
import grinderAudioParamContract from '../services/grinderAudioParamContract.json';

export type GrinderAudioParamDescriptor = {
    name: string;
    defaultValue: number;
    minValue: number;
    maxValue: number;
    automationRate: 'a-rate';
};

export const GRINDER_AUDIO_PARAM_DESCRIPTORS: readonly GrinderAudioParamDescriptor[] = grinderAudioParamContract.map(
    ({ name, defaultValue, minValue, maxValue }) => ({
        name,
        defaultValue,
        minValue,
        maxValue,
        automationRate: 'a-rate',
    })
);

export const GRINDER_TIMED_PARAM_DESCRIPTORS: readonly GrinderAudioParamDescriptor[] = grinderAudioParamContract.map(
    ({ name }) => ({
        name: getGrinderTimedParameterName(name),
        defaultValue: 0,
        minValue: 0,
        maxValue: MAX_GRINDER_TIMED_PARAMETER_TICKET,
        automationRate: 'a-rate',
    })
);

export const GRINDER_PARAM_DESCRIPTORS = [...GRINDER_AUDIO_PARAM_DESCRIPTORS, ...GRINDER_TIMED_PARAM_DESCRIPTORS];

export const MAX_GRINDER_BLOCK_SIZE = 2048;

/**
 * Shared-layout constant for the automation SAB, and **not** a loop bound.
 *
 * The automation buffer is one flat `f32` region with two parts: a header of
 * one value-count per parameter, then a value region of one
 * `MAX_GRINDER_BLOCK_SIZE`-wide block per parameter. Both sides compute the
 * start of the value region as *the number of automatable parameters* —
 * `GRINDER_AUTOMATABLE_PARAM_COUNT + index * stride`, here in `process()` and
 * in Rust's `apply_automatable_constants` / `apply_automatable_frame`. Rust
 * derives its copy from `GRINDER_AUTOMATABLE_PARAM_CONTRACT.len()`, its own
 * parameter contract; a crate test pins that contract against this JSON
 * contract via `include_str!`, and a WASM layout check welds this derivation to
 * the shipped binary.
 *
 * Deriving it means the two bases cannot drift apart: a parameter added to the
 * contract moves Rust's base, and a pinned literal here would leave every
 * parameter's value written one float short of where Rust reads it. Rust then
 * reads whatever sits in the slot it *does* index — for the constant
 * (`valueCount === 1`) case that is an untouched `0.0`, which `clamp` accepts,
 * so every knob silently collapses to its minimum and the amp renders
 * near-silent. Nothing traps: this view is *smaller* than Rust's storage, so
 * the write stays comfortably in bounds.
 */
export const GRINDER_AUTOMATABLE_PARAM_COUNT = GRINDER_AUDIO_PARAM_DESCRIPTORS.length;
export const GRINDER_AUTOMATION_BUFFER_SIZE =
    GRINDER_AUTOMATABLE_PARAM_COUNT + GRINDER_AUTOMATABLE_PARAM_COUNT * MAX_GRINDER_BLOCK_SIZE;
