use super::super::test_support::{noise_block, SAMPLE_RATE};
use super::*;
use std::f32::consts::PI;

// ---- wasm boundary --------------------------------------------------

/// `source_id` is a `u8` from the wasm boundary and `mod_values` holds
/// sixteen entries, so the per-sample matrix pass indexed an array of 16
/// with a number up to 255. In a wasm build the resulting panic aborts,
/// and the thread it aborts is the AudioWorklet's: the track goes silent
/// and stays silent until the graph is rebuilt.
///
/// Rejected at the setter rather than clamped, so this also asserts the
/// call changed nothing — a clamp would have quietly modulated from
/// whichever source the clamp landed on.
#[test]
fn a_modulation_source_that_does_not_exist_is_a_safe_no_op() {
    let mut seed = 91u32;
    let input_l = noise_block(2048, &mut seed);
    let input_r = noise_block(2048, &mut seed);

    let mut reference = BacteriaEngine::new(SAMPLE_RATE);
    let mut reference_l = input_l.clone();
    let mut reference_r = input_r.clone();
    reference.process_block(&mut reference_l, &mut reference_r);

    let mut hostile = BacteriaEngine::new(SAMPLE_RATE);
    for source_id in [MOD_SOURCE_COUNT as u8, 100, u8::MAX] {
        hostile.add_mod_assignment(source_id, 1, 1.0);
    }
    hostile.add_mod_assignment(0, u16::MAX, 1.0);
    assert_eq!(
        hostile.mod_assignments.len(),
        0,
        "an assignment naming a source or target that does not exist was stored"
    );

    let mut hostile_l = input_l.clone();
    let mut hostile_r = input_r.clone();
    hostile.process_block(&mut hostile_l, &mut hostile_r);

    assert_eq!(
        hostile_l, reference_l,
        "a rejected assignment still moved the output"
    );
}

/// Same boundary, the other table: `macro_index` is a `u8` indexing eight
/// macros.
#[test]
fn a_macro_index_that_does_not_exist_is_a_safe_no_op() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    for macro_index in [MACRO_COUNT as u8, 40, u8::MAX] {
        engine.add_macro_mapping(macro_index, 1, 0.0, 1.0);
    }
    engine.add_macro_mapping(0, u16::MAX, 0.0, 1.0);
    assert_eq!(
        engine.macro_mappings.len(),
        0,
        "a mapping naming a macro or target that does not exist was stored"
    );

    let mut seed = 5u32;
    let mut left = noise_block(512, &mut seed);
    let mut right = noise_block(512, &mut seed);
    engine.process_block(&mut left, &mut right);
}

/// `add_macro_mapping` had no ceiling at all where `add_mod_assignment`
/// had one. It is a wasm export reached from the worklet, so every push
/// past capacity reallocated on the audio thread, and nothing ever removed
/// an entry — a caller re-sending its mapping table grew both the
/// allocation and the per-sample pass without bound.
///
/// The capacity assertion is the allocation claim: `new` reserves the
/// ceiling, so a bounded table never reallocates.
#[test]
fn macro_mappings_stop_at_their_ceiling_without_reallocating() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    let reserved = engine.macro_mappings.capacity();
    assert_eq!(reserved, MAX_MACRO_MAPPINGS);

    for _ in 0..(MAX_MACRO_MAPPINGS * 8) {
        engine.add_macro_mapping(0, 1, 0.0, 1.0);
    }

    assert_eq!(engine.macro_mappings.len(), MAX_MACRO_MAPPINGS);
    assert_eq!(
        engine.macro_mappings.capacity(),
        reserved,
        "the mapping table reallocated on the audio thread"
    );
}

// ---- modulation matrix ------------------------------------------------

/// The matrix pass cleared all 1024 offset slots on the way into every
/// sample — 4 kB of stores, ~49 M/s at 48 kHz — to make room for at most a
/// handful of live modulations, and did it before checking whether there
/// were any. Only the slots something targets are cleared now, so the
/// clearing has to actually reach them: an offset that is accumulated
/// without being cleared grows by its own value every sample.
///
/// Read straight off the offset array, because a level assertion could not
/// tell an offset of 0.5 from one of 0.5 × block length once the gain
/// clamp and the smoother are in the way.
#[test]
fn a_modulation_offset_is_recomputed_each_sample_rather_than_accumulated() {
    const OFFSET: f32 = 0.5;
    const BAND_0_GAIN_TARGET: u16 = 1;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    // A macro mapping is a constant source, so the expected offset is
    // exactly its mapped value on every sample.
    engine.add_macro_mapping(0, BAND_0_GAIN_TARGET, OFFSET, OFFSET);

    let mut seed = 11u32;
    let mut left = noise_block(1_024, &mut seed);
    let mut right = noise_block(1_024, &mut seed);
    engine.process_block(&mut left, &mut right);

    let offset = engine.param_offsets[BAND_0_GAIN_TARGET as usize];
    assert!(
        (offset - OFFSET).abs() < 1.0e-4,
        "the band 0 gain offset reached {offset} against a constant {OFFSET} — \
         the matrix is accumulating across samples instead of being recomputed"
    );
}

/// With nothing assigned — the state every shipped preset is in — the pass
/// does no work at all, and the offsets it would have written stay zero so
/// the mix and the band gains are untouched.
#[test]
fn an_unmodulated_engine_leaves_every_offset_alone() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    let mut seed = 13u32;
    let mut left = noise_block(512, &mut seed);
    let mut right = noise_block(512, &mut seed);
    engine.process_block(&mut left, &mut right);

    assert_eq!(engine.modulated_target_count, 0);
    assert!(engine.param_offsets.iter().all(|offset| *offset == 0.0));
}

/// The macros are mirrored into the modulation source table at control
/// rate now rather than being re-copied for all eight on every sample.
/// That mirror is what a macro-sourced assignment reads, so it has to be
/// current before the first sample of the block that follows the move —
/// and correct at rest, since the macros start centred rather than at zero.
#[test]
fn a_macro_reaches_the_matrix_as_a_modulation_source() {
    const MACRO_1_SOURCE: u8 = MACRO_SOURCE_BASE as u8;
    const MIX_TARGET: u16 = 0;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.add_mod_assignment(MACRO_1_SOURCE, MIX_TARGET, 1.0);

    let mut seed = 3u32;
    let mut left = noise_block(64, &mut seed);
    let mut right = noise_block(64, &mut seed);
    engine.process_block(&mut left, &mut right);
    assert!(
        (engine.param_offsets[MIX_TARGET as usize] - DEFAULT_MACRO).abs() < 1.0e-6,
        "a macro at rest reached the matrix as {}",
        engine.param_offsets[MIX_TARGET as usize]
    );

    engine.set_param("macro1", 0.25);
    let mut moved_l = noise_block(64, &mut seed);
    let mut moved_r = noise_block(64, &mut seed);
    engine.process_block(&mut moved_l, &mut moved_r);
    assert!(
        (engine.param_offsets[MIX_TARGET as usize] - 0.25).abs() < 1.0e-6,
        "moving macro1 did not reach the matrix: {}",
        engine.param_offsets[MIX_TARGET as usize]
    );
}

/// The UI's remove, undo, and a patch reload all replace the whole
/// assignment table through `clear_mod_assignments` + re-add. After the
/// clear, a target only the removed assignment wrote must stop resolving —
/// and return to rest, because a slot that left the table is never
/// re-zeroed by the per-sample pass. A target a macro mapping still writes
/// keeps resolving through the mapping, so a shared slot survives.
#[test]
fn clearing_assignments_stops_them_and_releases_their_offsets() {
    const MACRO_1_SOURCE: u8 = MACRO_SOURCE_BASE as u8;
    const MIX_TARGET: u16 = 0;
    const BAND_0_GAIN_TARGET: u16 = 1;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    // Mix is written by the assignment alone; the band 0 gain is written by
    // both the assignment and a constant macro mapping.
    engine.add_mod_assignment(MACRO_1_SOURCE, MIX_TARGET, 1.0);
    engine.add_mod_assignment(MACRO_1_SOURCE, BAND_0_GAIN_TARGET, 1.0);
    engine.add_macro_mapping(0, BAND_0_GAIN_TARGET, 0.25, 0.25);

    let mut seed = 17u32;
    let mut left = noise_block(64, &mut seed);
    let mut right = noise_block(64, &mut seed);
    engine.process_block(&mut left, &mut right);
    assert!(
        (engine.param_offsets[MIX_TARGET as usize] - DEFAULT_MACRO).abs() < 1.0e-6,
        "fixture: the assignment must be live before the clear, saw {}",
        engine.param_offsets[MIX_TARGET as usize]
    );

    engine.clear_mod_assignments();
    assert_eq!(
        engine.mod_assignments.len(),
        0,
        "the clear must empty the assignment table"
    );

    let mut left = noise_block(64, &mut seed);
    let mut right = noise_block(64, &mut seed);
    engine.process_block(&mut left, &mut right);
    assert_eq!(
        engine.param_offsets[MIX_TARGET as usize], 0.0,
        "a cleared assignment's slot must rest at zero, saw {}",
        engine.param_offsets[MIX_TARGET as usize]
    );
    assert!(
        (engine.param_offsets[BAND_0_GAIN_TARGET as usize] - 0.25).abs() < 1.0e-6,
        "a slot a macro mapping still writes must keep resolving, saw {}",
        engine.param_offsets[BAND_0_GAIN_TARGET as usize]
    );
    assert_eq!(
        engine.modulated_target_count, 1,
        "only the mapping's target may stay in the modulated set"
    );
}

// ── Modulation must reach the band modules (#2389) ─────────────────────

/// Render `freq` through a one-band engine with distortion and filter
/// engaged; return (rms, peak) over the settled tail.
fn shaped_band_render(engine: &mut BacteriaEngine, freq: f32) -> (f32, f32) {
    let mut left = [0.0_f32; 128];
    let mut right = [0.0_f32; 128];
    let total_blocks = 48_000 * 3 / 5 / 128;
    let measure_from_block = 48_000 / 5 / 128;
    let mut energy = 0.0_f64;
    let mut count = 0_usize;
    let mut peak = 0.0_f32;
    for block in 0..total_blocks {
        for (j, slot) in left.iter_mut().enumerate() {
            *slot = (2.0 * PI * freq * ((block * 128 + j) as f32) / 48_000.0).sin();
        }
        right.copy_from_slice(&left);
        engine.process_block(&mut left, &mut right);
        if block >= measure_from_block {
            energy += left.iter().map(|s| (*s as f64) * (*s as f64)).sum::<f64>();
            count += left.len();
            peak = peak.max(left.iter().fold(0.0_f32, |acc, s| acc.max(s.abs())));
        }
    }
    ((energy / count.max(1) as f64).sqrt() as f32, peak)
}

/// A one-band engine with both stages on, Macro 1 at centre.
fn shaped_band_engine() -> BacteriaEngine {
    let mut engine = BacteriaEngine::new(48_000.0);
    engine.set_param("bandCount", 1.0);
    engine.set_param("band0_distortionEnabled", 1.0);
    engine.set_param("band0_filterEnabled", 1.0);
    engine.set_param("macro1", 0.5);
    engine
}

/// The engine accepted `add_mod_assignment` calls from day one, but their
/// offsets were only wired to the global mix and the per-band gains, so
/// turning Macro 1 or an LFO could not move Drive, Filter, or any other
/// module. The module slots must carry the resolved offsets into the
/// band's stages, and an assignment with no depth must change nothing.
#[test]
fn mod_assignments_reach_band_drive_and_filter_cutoff() {
    // Drive: Macro 1 feeds band 0's drive slot with amount 200, resolving
    // to +100 drive units on top of the stored 25 — the shaper crushes.
    let mut driven = shaped_band_engine();
    driven.add_mod_assignment(6, BAND_MODULE_BASE as u16 + BAND_MOD_DRIVE as u16, 200.0);

    let mut untouched = shaped_band_engine();
    untouched.add_mod_assignment(6, BAND_MODULE_BASE as u16 + BAND_MOD_DRIVE as u16, 0.0);

    let (driven_rms, driven_peak) = shaped_band_render(&mut driven, 200.0);
    let (untouched_rms, untouched_peak) = shaped_band_render(&mut untouched, 200.0);
    assert!(
        driven_peak < untouched_peak * 0.8,
        "an assignment on band 0's drive must reshape the band: driven peak \
         {driven_peak} against {untouched_peak}"
    );
    assert!(
        driven_rms < untouched_rms * 0.8,
        "drive modulation must be audible in the band's level: {driven_rms} \
         against {untouched_rms}"
    );

    // Filter cutoff: the same machinery, different slot — Macro 1 pulls
    // band 0's cutoff ~6 kHz below its stored 8 kHz, and a 4 kHz tone
    // then sits an octave above the moving cutoff.
    let mut dark = shaped_band_engine();
    dark.add_mod_assignment(
        6,
        BAND_MODULE_BASE as u16 + BAND_MOD_FILTER_CUTOFF as u16,
        -11_900.0,
    );

    let mut open = shaped_band_engine();

    let (dark_rms, _) = shaped_band_render(&mut dark, 4_000.0);
    let (open_rms, _) = shaped_band_render(&mut open, 4_000.0);
    assert!(
        dark_rms < open_rms * 0.5 && open_rms > 0.01,
        "an assignment on band 0's filter cutoff must move the split: \
         {dark_rms} against {open_rms}"
    );
}
