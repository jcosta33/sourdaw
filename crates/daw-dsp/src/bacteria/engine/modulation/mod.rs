use super::BacteriaEngine;
use super::MAX_BANDS;

#[cfg(test)]
mod tests;

pub(super) const MAX_MOD_ASSIGNMENTS: usize = 64;

/// Ceiling on stored macro mappings.
///
/// `add_macro_mapping` is a wasm export reached from the worklet — the audio
/// thread — and used to push onto an uncapped `Vec`. Every call past the
/// current capacity reallocated on that thread, and nothing ever removed an
/// entry, so a UI that re-sent its mapping table grew the per-sample
/// modulation pass without bound. Matched to [`MAX_MOD_ASSIGNMENTS`] because
/// the two tables are the same kind of thing and are walked by the same loop.
pub(super) const MAX_MACRO_MAPPINGS: usize = 64;

/// Number of addressable modulation target slots.
///
/// `target_param` is a `u16` at the wasm boundary, so it spans far more than
/// this; ids at or above it are rejected by the setters rather than clamped,
/// since a clamp would silently retarget a mapping onto a parameter the caller
/// did not name.
pub(super) const PARAM_OFFSET_COUNT: usize = 1024;

/// Modulation target layout beyond the original mix / band-gain ids (#2389).
///
/// `BAND_MODULE_BASE + band * BAND_MODULE_STRIDE + slot` addresses one
/// parameter of one band's effect chain, so an assignment can name Drive or
/// Filter Cutoff with per-band destination identity:
///
/// - slot 0: `drive` (distortion drive, the knob's own 0–100 units)
/// - slot 1: `filterCutoff` (Hz, the knob's own units)
///
/// Remaining slots in each stride are reserved; targets at or beyond
/// [`PARAM_TARGET_COUNT`] name nothing and are rejected by the setters.
const BAND_MODULE_BASE: usize = 16;
const BAND_MODULE_STRIDE: usize = 16;
const BAND_MOD_DRIVE: usize = 0;
const BAND_MOD_FILTER_CUTOFF: usize = 1;

/// Highest valid modulation target + 1: mix, six band gains, and the six
/// per-band module strides.
const PARAM_TARGET_COUNT: usize = BAND_MODULE_BASE + MAX_BANDS * BAND_MODULE_STRIDE;

/// Distinct target slots the modulation pass can have to clear in one sample.
pub(super) const MAX_MODULATED_TARGETS: usize = MAX_MOD_ASSIGNMENTS + MAX_MACRO_MAPPINGS;

/// Modulation sources the matrix can read from, and macro controls.
///
/// `source_id` and `macro_index` both arrive as `u8` from the wasm boundary,
/// which spans sixteen times the sources and thirty-two times the macros that
/// exist. Indexing either array with an unchecked one panics, and a panic in a
/// wasm build aborts — on the audio thread that is the AudioWorklet, so the
/// track goes silent and stays silent until the graph is rebuilt. The setters
/// reject out-of-range ids instead.
pub(super) const MOD_SOURCE_COUNT: usize = 16;
pub(super) const MACRO_COUNT: usize = 8;

/// Where the macros appear in `mod_values`, mirroring the source-id table
/// `BacteriaInstance::add_mod_assignment` documents.
const MACRO_SOURCE_BASE: usize = 6;

/// Centre position of a macro control.
pub(super) const DEFAULT_MACRO: f32 = 0.5;

/// `mod_values` before a single sample has been processed.
///
/// The macros are copied into their source slots at control rate rather than
/// once per sample, so the resting state has to already agree with the resting
/// macro values or the first block reads a modulation depth of zero from
/// controls that are sitting at centre.
pub(super) const MOD_VALUES_AT_REST: [f32; MOD_SOURCE_COUNT] = {
    let mut values = [0.0; MOD_SOURCE_COUNT];
    let mut index = 0;
    while index < MACRO_COUNT {
        values[MACRO_SOURCE_BASE + index] = DEFAULT_MACRO;
        index += 1;
    }
    values
};

/// Modulation assignment: source → target with amount.
///
/// `source_id` and `target_param` are validated by
/// [`BacteriaEngine::add_mod_assignment`] before an entry is ever built, so
/// the per-sample pass can index with them. Nothing else constructs one.
#[derive(Clone)]
#[allow(dead_code)]
pub(super) struct ModAssignment {
    source_id: u8,
    target_param: u16,
    amount: f32,
    active: bool,
}

/// Macro mapping entry.
///
/// `macro_index` and `target_param` carry the same guarantee as
/// [`ModAssignment`], established by [`BacteriaEngine::add_macro_mapping`].
#[derive(Clone)]
#[allow(dead_code)]
pub(super) struct MacroMapping {
    macro_index: u8,
    target_param: u16,
    min_value: f32,
    max_value: f32,
    active: bool,
}

#[allow(dead_code)]
/// The modulation matrix's resolved contribution to one band for this
/// sample, consumed by [`super::band_chain::BandChain::process_sample`]. Additive in each
/// parameter's own units, matching the existing mix and band-gain offsets.
#[derive(Clone, Copy, Default)]
pub(super) struct BandModOffsets {
    pub(super) gain: f32,
    pub(super) drive: f32,
    pub(super) filter_cutoff: f32,
}

/// Simple step sequencer modulation source.
#[allow(dead_code)]
pub(super) struct StepSequencer {
    steps: Vec<f32>,
    pub(super) num_steps: usize,
    position: f32,
    pub(super) rate: f32, // Hz
    sample_rate: f32,
}

impl StepSequencer {
    pub(super) fn new(sample_rate: f32) -> Self {
        Self {
            steps: vec![0.0; 32],
            num_steps: 16,
            position: 0.0,
            rate: 4.0,
            sample_rate,
        }
    }

    pub(super) fn set_step(&mut self, index: usize, value: f32) {
        if index < self.steps.len() {
            self.steps[index] = value.clamp(-1.0, 1.0);
        }
    }

    pub(super) fn next(&mut self) -> f32 {
        let step_inc = self.rate / self.sample_rate;
        self.position += step_inc;
        if self.position >= self.num_steps as f32 {
            self.position -= self.num_steps as f32;
        }
        let idx = (self.position as usize) % self.num_steps;
        self.steps[idx]
    }

    /// Restart the gate at step zero, so a program change begins the pattern
    /// from its first step rather than wherever the old program's clock was.
    pub(super) fn reset(&mut self) {
        self.position = 0.0;
    }
}

impl BacteriaEngine {
    /// Resolve the modulation matrix into `param_offsets` for this sample.
    ///
    /// Stays per-sample because its sources are audio-rate — an LFO or the
    /// envelope follower on a band gain has to arrive sample by sample or it
    /// steps — but it no longer *costs* per sample what it used to. The pass
    /// cleared all 1024 offset slots on the way in, 4 kB of stores per sample,
    /// to make room for at most a handful of live modulations; it did that with
    /// no modulation configured at all, which is the state every shipped preset
    /// is in, because the clear came before the check that there was anything
    /// to write. Only the slots something targets need clearing, and
    /// `modulated_targets` is that set, gathered when the tables grow.
    ///
    /// The bounds test each write used to carry is gone with it: both setters
    /// reject an out-of-range target before an entry exists, so a stored one
    /// addresses a slot that is there.
    /// Read one band's resolved modulation offsets out of `param_offsets`.
    pub(super) fn band_mod_offsets(&self, band: usize) -> BandModOffsets {
        let base = BAND_MODULE_BASE + band * BAND_MODULE_STRIDE;
        BandModOffsets {
            gain: self.param_offsets[1 + band],
            drive: self.param_offsets[base + BAND_MOD_DRIVE],
            filter_cutoff: self.param_offsets[base + BAND_MOD_FILTER_CUTOFF],
        }
    }

    pub(super) fn evaluate_modulation(&mut self) {
        if self.modulated_target_count == 0 {
            return;
        }

        for index in 0..self.modulated_target_count {
            self.param_offsets[self.modulated_targets[index] as usize] = 0.0;
        }

        for index in 0..self.mod_assignments.len() {
            let assignment = &self.mod_assignments[index];
            if !assignment.active {
                continue;
            }
            let source = self.mod_values[assignment.source_id as usize];
            self.param_offsets[assignment.target_param as usize] += source * assignment.amount;
        }

        for index in 0..self.macro_mappings.len() {
            let mapping = &self.macro_mappings[index];
            if !mapping.active {
                continue;
            }
            let source = self.macros[mapping.macro_index as usize];
            let mapped = mapping.min_value + source * (mapping.max_value - mapping.min_value);
            self.param_offsets[mapping.target_param as usize] += mapped;
        }
    }

    /// Move one macro control, and its mirror in the modulation source table.
    ///
    /// The mirror used to be re-copied for all eight macros on every sample,
    /// which is control-rate data being refreshed at audio rate. It can only
    /// change here.
    pub(super) fn set_macro(&mut self, index: usize, value: f32) {
        self.macros[index] = value;
        self.mod_values[MACRO_SOURCE_BASE + index] = value;
    }

    /// Add a modulation assignment.
    ///
    /// Ignores an assignment naming a source or a target that does not exist,
    /// and one arriving past [`MAX_MOD_ASSIGNMENTS`]. Both ids cross the wasm
    /// boundary as raw integers wider than the tables they index, and the
    /// per-sample pass indexes with them directly; a rejected call is a no-op
    /// where an accepted bad one would abort the AudioWorklet.
    pub fn add_mod_assignment(&mut self, source_id: u8, target_param: u16, amount: f32) {
        if source_id as usize >= MOD_SOURCE_COUNT || target_param as usize >= PARAM_TARGET_COUNT {
            return;
        }
        if self.mod_assignments.len() == MAX_MOD_ASSIGNMENTS {
            return;
        }
        self.mod_assignments.push(ModAssignment {
            source_id,
            target_param,
            amount,
            active: true,
        });
        self.note_modulated_target(target_param);
    }

    /// Add a macro mapping.
    ///
    /// Carries the same rejections as [`Self::add_mod_assignment`], plus a
    /// ceiling this call did not have at all: it pushed onto an uncapped `Vec`
    /// from the audio thread, so a caller re-sending its mapping table both
    /// reallocated there and grew the per-sample pass without bound.
    pub fn add_macro_mapping(
        &mut self,
        macro_index: u8,
        target_param: u16,
        min_value: f32,
        max_value: f32,
    ) {
        if macro_index as usize >= MACRO_COUNT || target_param as usize >= PARAM_TARGET_COUNT {
            return;
        }
        if self.macro_mappings.len() == MAX_MACRO_MAPPINGS {
            return;
        }
        self.macro_mappings.push(MacroMapping {
            macro_index,
            target_param,
            min_value,
            max_value,
            active: true,
        });
        self.note_modulated_target(target_param);
    }

    /// Record that something now writes `target`, so the per-sample pass knows
    /// to clear that slot and only that slot.
    ///
    /// Linear scan for the duplicate check: the list is bounded by
    /// [`MAX_MODULATED_TARGETS`] and this only runs when a table grows, which
    /// is control rate. Never removes, because neither table does.
    fn note_modulated_target(&mut self, target: u16) {
        if self.modulated_targets[..self.modulated_target_count].contains(&target) {
            return;
        }
        self.modulated_targets[self.modulated_target_count] = target;
        self.modulated_target_count += 1;
    }

    /// Drop every modulation assignment, leaving the macro mappings alone.
    ///
    /// The table is append-only at the wasm boundary apart from this: removal,
    /// undo, and a patch reload all arrive from the UI as "replace the whole
    /// table", which the caller spells clear-then-re-add through
    /// [`Self::add_mod_assignment`]. Clearing has to retire the cleared targets
    /// from [`Self::modulated_targets`] — otherwise the per-sample pass would
    /// go on re-zeroing slots nothing writes any more — and zero
    /// [`Self::param_offsets`], because a slot that just left the table is
    /// never cleared again and would otherwise hold its last resolved offset
    /// forever. A target a macro mapping still writes is re-noted below, so
    /// sharing a slot between an assignment and a mapping survives the clear.
    pub fn clear_mod_assignments(&mut self) {
        self.mod_assignments.clear();
        self.rebuild_modulated_targets();
    }

    /// Recompute [`Self::modulated_targets`] from both tables and drop every
    /// resolved offset.
    ///
    /// Index-walked rather than iterated by reference: [`Self::note_modulated_target`]
    /// takes `&mut self`, and index reads end their borrow before the call.
    fn rebuild_modulated_targets(&mut self) {
        self.modulated_target_count = 0;
        for index in 0..self.mod_assignments.len() {
            let target = self.mod_assignments[index].target_param;
            self.note_modulated_target(target);
        }
        for index in 0..self.macro_mappings.len() {
            let target = self.macro_mappings[index].target_param;
            self.note_modulated_target(target);
        }
        self.param_offsets = [0.0; PARAM_OFFSET_COUNT];
    }
}
