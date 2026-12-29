//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::DeviceParam;
// @generated-imports-end

use super::*;

/// The persisted record's route applies the name
/// [`BacteriaBody::set_param`] refuses on the audio thread.
///
/// The refusal is only sound if there is a thread where that name *does*
/// land: a body that dropped `phaserStages` everywhere would satisfy
/// `a_bacteria_body_drops_the_allocating_names_on_the_audio_thread`
/// while quietly rendering a saved project's phaser with the wrong stage
/// count. So the same name is put through
/// [`PluginCore::bacteria_with_patch`] here, where
/// [`BacteriaBody::load_patch`] writes the engine directly, and the two
/// stage counts have to render differently.
///
/// Twelve against six because six is what `Phaser::new` builds
/// (`crates/daw-dsp/src/bacteria/chorus.rs`), so twelve is the count whose
/// `resize_with` reallocates — the arm the audio-thread door exists to
/// keep off the callback. The phaser is engaged at full mix so the
/// difference is the whole of the band's output rather than a fraction of
/// it.
#[test]
fn a_bacteria_patch_applies_the_allocating_names_control_side() {
    const FRAMES: usize = 512;

    let material = bacteria_burst_material(FRAMES);
    let twelve = bacteria_render(
        &mut bacteria_body(&bacteria_patch(&[
            ("band0_phaserEnabled", 1.0),
            ("band0_phaserMix", 1.0),
            ("band0_phaserStages", 12.0),
        ])),
        &material,
    );
    let six = bacteria_render(
        &mut bacteria_body(&bacteria_patch(&[
            ("band0_phaserEnabled", 1.0),
            ("band0_phaserMix", 1.0),
            ("band0_phaserStages", 6.0),
        ])),
        &material,
    );

    assert!(
        six.iter().any(|sample| *sample != 0.0),
        "the six-stage render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        twelve, six,
        "the patch route never reached the stage-count arm, so a saved project's phaser \
         renders with the count the constructor built rather than the one it stored"
    );
}

/// The body renders the same samples whatever length the callback is.
///
/// This is what licenses [`BacteriaBody::process`] handing the engine the
/// whole callback in one call where the amp and the instrument bodies
/// split into the worklet's 128-frame quantum: the engine's
/// `process_block` is a per-sample loop whose only per-block statement is
/// a copy of the band meters, so the split cannot change a sample. Pinned
/// rather than reasoned, because the reasoning is about code in another
/// crate that is free to grow block-scoped state.
///
/// The patch engages the stages that carry state across samples in
/// different ways: the filter with its own envelope follower, the
/// granular stage's overlapping grains, the chorus and phaser with their
/// internal LFOs, and the spectral stage — the one framed transform in
/// the chain, and so the stage a run split could most plausibly disturb,
/// because its hop boundaries fall wherever the sample counter says
/// rather than wherever a call ends.
///
/// Rendered over 4096 frames rather than the 512 an unframed patch would
/// need: the spectral stage reports a 2048-sample window, every band and
/// the dry tap are padded out to it, and a shorter render would compare
/// two buffers of alignment-ring silence.
#[test]
fn a_bacteria_body_renders_the_same_whatever_the_callback_length() {
    const RUN: usize = 128;
    const RUNS: usize = 32;
    const FRAMES: usize = RUN * RUNS;

    let patch = bacteria_patch(&[
        ("band0_filterEnabled", 1.0),
        ("band0_filterCutoff", 1_200.0),
        ("band0_filterResonance", 0.7),
        ("band0_filterEnvAmount", 4_000.0),
        ("band0_chorusEnabled", 1.0),
        ("band0_phaserEnabled", 1.0),
        ("band0_granularEnabled", 1.0),
        ("band0_grainDensity", 40.0),
        // 10 ms rather than the 100 ms default: a grain reads
        // `grainPosOffset` behind the write head, and at the default a
        // 4096-frame render would window nothing but the zeros a fresh
        // ring was built with.
        ("band0_grainPosOffset", 10.0),
        ("band0_grainMix", 1.0),
        ("band0_spectralEnabled", 1.0),
        ("band0_spectralBlur", 0.5),
        ("band0_spectralMix", 1.0),
    ]);
    let material = bacteria_burst_material(FRAMES);

    let mut whole = bacteria_body(&patch);
    let one_call = bacteria_render(&mut whole, &material);

    let mut split = bacteria_body(&patch);
    let mut split_left = material.clone();
    let mut split_right = material.clone();
    for run in 0..RUNS {
        let span = run * RUN..(run + 1) * RUN;
        split.process(&mut split_left[span.clone()], &mut split_right[span]);
    }

    assert!(
        one_call.iter().any(|sample| *sample != 0.0),
        "the one-call render is silent, so an equality against it proves nothing"
    );
    assert_eq!(
        one_call, split_left,
        "the body renders different samples for a callback split into runs, so handing \
         the engine the whole callback is not the same processing the worklet performs"
    );
}

/// A modulation-assignment row modulates the target it names, and a
/// table cleared before anything renders leaves the body indistinguishable
/// from one that never had a row.
///
/// Source `0` and target `1` are LFO1 and band 0's gain offset
/// (`bacteriaModSourceId`/`bacteriaModTargetId` in
/// `BacteriaModulationIds.ts`) — the same pair the dock's own add flow
/// offers first, and the "the band pumps" behaviour this whole slice
/// exists to carry onto the native engine. LFO1 free-runs every sample
/// regardless of whether anything reads it
/// (`BacteriaEngine::process_block`), so a table naming it as a source
/// is exercised on every sample of an 8192-frame burst rather than
/// depending on when the render happens to sample its phase.
#[test]
fn a_bacteria_mod_assignment_modulates_the_render_and_an_empty_table_matches_the_untouched_one() {
    const FRAMES: usize = 8192;

    let patch = bacteria_patch(&[("bandCount", 1.0)]);
    let material = bacteria_burst_material(FRAMES);

    let mut untouched = bacteria_body(&patch);
    let untouched_render = bacteria_render(&mut untouched, &material);

    let mut modulated = bacteria_body_with_assignments(&patch, &[(0, 1, 0.8)]);
    let modulated_render = bacteria_render(&mut modulated, &material);

    // Cleared before this body has processed a single sample, so the
    // comparison below isolates `clear_mod_assignments` from any state
    // the earlier render would otherwise have left behind.
    let mut cleared = bacteria_body_with_assignments(&patch, &[(0, 1, 0.8)]);
    cleared.clear_mod_assignments();
    let cleared_render = bacteria_render(&mut cleared, &material);

    assert!(
        untouched_render.iter().any(|sample| *sample != 0.0),
        "the untouched render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        modulated_render, untouched_render,
        "the modulation-assignment row left the render unchanged, so it is not audible"
    );
    assert_eq!(
        cleared_render, untouched_render,
        "a table cleared before rendering still moved the render away from the untouched one"
    );
}

/// The live-apply arms themselves — `AudioScheduler::apply_command`'s
/// `GraphCommand::ClearModAssignments` and `GraphCommand::AddModAssignment`
/// — rather than the [`BacteriaBody`] methods the test above calls
/// directly. This sends the same fenced batch a real edit does
/// (`EngineHandle::send_graph_batch`, mirrored by [`Harness::send_in_one_drain`])
/// through the command ring so the drain path itself is exercised, not
/// just the DSP it forwards to.
///
/// Three fresh harnesses, mutated before their first render, for the same
/// reason the test above builds three fresh bodies: a bit-exact clear
/// comparison must not depend on internal filter/envelope state a mid-stream
/// mutation could leave diverging from a body that was never modulated.
#[test]
fn a_fenced_mod_assignment_batch_reaches_the_live_topology_through_the_command_ring() {
    const FRAMES: usize = 8192;

    let patch = bacteria_patch(&[("bandCount", 1.0)]);
    let material = bacteria_burst_material(FRAMES);

    let mut untouched = Harness::new(32);
    track_with_bacteria(&mut untouched, material.clone(), &patch);
    untouched.playing();
    let (untouched_render, _) = untouched.render(FRAMES);

    let mut modulated = Harness::new(32);
    track_with_bacteria(&mut modulated, material.clone(), &patch);
    modulated.send_in_one_drain([
        GraphCommand::ClearModAssignments(7),
        GraphCommand::AddModAssignment {
            effect_id: 7,
            source_id: 0,
            target_param: 1,
            amount: 0.8,
        },
    ]);
    modulated.playing();
    let (modulated_render, _) = modulated.render(FRAMES);

    let mut cleared = Harness::new(32);
    track_with_bacteria(&mut cleared, material, &patch);
    cleared.send_in_one_drain([
        GraphCommand::ClearModAssignments(7),
        GraphCommand::AddModAssignment {
            effect_id: 7,
            source_id: 0,
            target_param: 1,
            amount: 0.8,
        },
    ]);
    cleared.send_in_one_drain([GraphCommand::ClearModAssignments(7)]);
    cleared.playing();
    let (cleared_render, _) = cleared.render(FRAMES);

    assert!(
        untouched_render.iter().any(|sample| *sample != 0.0),
        "the untouched render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        modulated_render, untouched_render,
        "the live AddModAssignment arm left the render unchanged, so it never reached the body"
    );
    assert_eq!(
        cleared_render, untouched_render,
        "a fenced clear-only batch through the live ClearModAssignments arm did not clear the row"
    );
}

/// Both arms address an id that resolves to a real, non-Bacteria body
/// (a detached Knead, registered but never placed on a track): the same
/// refusal path `apply_command`'s doc comment describes for a
/// non-Bacteria id, counted through `record_unmapped_set_param_call` the
/// way an unmapped `SetParam` is. This proves the ring-level drain
/// reaches that refusal without panicking, rather than trusting the two
/// arms' shared doc comment.
#[test]
fn a_fenced_mod_assignment_batch_aimed_at_a_non_bacteria_effect_id_is_refused_without_panic() {
    const KNEAD_ID: usize = 11;

    let mut harness = Harness::new(32);
    harness.send(GraphCommand::AddDetachedEffect(
        KNEAD_ID,
        knead_instance(),
        None,
    ));
    harness.send_in_one_drain([
        GraphCommand::ClearModAssignments(KNEAD_ID),
        GraphCommand::AddModAssignment {
            effect_id: KNEAD_ID,
            source_id: 0,
            target_param: 1,
            amount: 0.8,
        },
    ]);
    harness.playing();
    let (left, right) = harness.render(256);

    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a refused mod-assignment command left the render producing non-finite samples"
    );
    assert_eq!(
        midi_diagnostics(&harness).unmapped_set_param_calls,
        2,
        "both commands aimed at a non-Bacteria id must be counted the way an unmapped SetParam is"
    );
}

/// A body built from the shipped default record reports the engine's own
/// figure, and a stage that moves that figure moves it.
///
/// Bacteria is the first built-in body whose engine reports a real
/// latency, and it is the figure the mapper publishes at registration
/// through [`PluginCore::declared_latency_frames`]: every hold the graph
/// takes for this device is derived from it, so it is pinned here — 2x
/// oversampling costs 6.5 base samples
/// (`crates/daw-dsp/src/primitives/oversample.rs`) and the report is
/// whole-sample, so a one-band serial default reports 7.
///
/// The spectral window is the second assertion because it is the one term
/// that follows an enable flag rather than a configured setup value
/// (`BandChain::spectral_latency_samples`): switching it on is what makes
/// a Bacteria's latency move during a session, which is the case
/// [`ActiveEffect::refresh_declared_latency`] exists to answer.
#[test]
fn a_bacteria_body_built_from_the_default_record_reports_the_engine_latency() {
    const OVERSAMPLED_2X: u32 = 7;
    /// `StftProcessor::new(2048)`'s window, which
    /// `BandChain::spectral_latency_samples` reports whole.
    const SPECTRAL_WINDOW: u32 = 2048;

    let default_record = bacteria_patch(&[
        ("band0_oversampling", 2.0),
        ("globalRouting", 0.0),
        ("bandCount", 1.0),
    ]);
    let with_spectral = bacteria_patch(&[
        ("band0_oversampling", 2.0),
        ("globalRouting", 0.0),
        ("bandCount", 1.0),
        ("band0_spectralEnabled", 1.0),
    ]);

    assert_eq!(
        bacteria_body(&default_record).latency_samples(),
        OVERSAMPLED_2X,
        "the shipped default record does not report the oversampler's own delay"
    );
    assert_eq!(
        bacteria_body(&with_spectral).latency_samples(),
        OVERSAMPLED_2X + SPECTRAL_WINDOW,
        "engaging the spectral stage did not add its analysis window to the report"
    );
}

/// A Bacteria on the strip, optionally written to after registration, and
/// the master it renders beside the diagnostics that count the write.
///
/// The patch engages band 0's filter, so the write below moves a stage
/// that is already in the path rather than switching one in.
fn render_bacteria_write(
    param: Option<(DeviceParam, f32)>,
) -> (Vec<f32>, ActiveMidiRtDiagnosticsSnapshot) {
    const CALLBACK: usize = 512;
    const CALLBACKS: usize = 4;

    let mut harness = Harness::new(32);
    track_with_bacteria(
        &mut harness,
        bacteria_burst_material(CALLBACK * CALLBACKS),
        &bacteria_patch(&[("band0_filterEnabled", 1.0)]),
    );
    if let Some((param, value)) = param {
        harness.send(GraphCommand::SetParam(7, param, value));
    }
    harness.playing();
    let (left, _right) = render_master(&mut harness, CALLBACK, CALLBACKS);
    let diagnostics = midi_diagnostics(&harness);
    (left, diagnostics)
}

/// A `SetParam` naming one band's own parameter reaches that band, and is
/// not counted as aimed at the wrong body.
///
/// `band0_filterCutoff` is a band-prefixed name, which is the spelling
/// most of this vocabulary reaches the engine in:
/// `BacteriaEngine::apply_param` strips the prefix and routes the write to
/// one band's chain before its global match ever runs. A low corner and a
/// high one against the same material separate the two renders on every
/// sample the low-pass rolls off.
#[test]
fn a_bacteria_write_by_name_changes_the_render() {
    let (untouched, untouched_diagnostics) = render_bacteria_write(None);
    let (low_corner, low_diagnostics) = render_bacteria_write(Some((
        DeviceParam::BuiltinNamed(bacteria_name("band0_filterCutoff")),
        200.0,
    )));
    let (high_corner, high_diagnostics) = render_bacteria_write(Some((
        DeviceParam::BuiltinNamed(bacteria_name("band0_filterCutoff")),
        18_000.0,
    )));

    assert!(
        untouched.iter().any(|sample| *sample != 0.0),
        "the unwritten render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        low_corner, untouched,
        "the band-prefixed write never reached the band's filter"
    );
    assert_ne!(
        low_corner, high_corner,
        "the two corners render the same samples, so this spec cannot tell a write apart \
         from no write"
    );
    assert_eq!(
        (
            untouched_diagnostics.unmapped_set_param_calls,
            low_diagnostics.unmapped_set_param_calls,
            high_diagnostics.unmapped_set_param_calls,
        ),
        (0, 0, 0),
        "a routed write was counted unrouted"
    );
}

/// A bypassed Bacteria hands its input on untouched.
///
/// The ramp names its own frame, so a pass that replayed a held block, or
/// one the multi-effect still ran over, reads as different numbers rather
/// than as the same silence. The harness declares nothing for this insert
/// and ships it no dry line, so the strip is a pass-through outright — the
/// patch reports 2048 samples of engine latency, and what is read here is
/// the bypassed pass alone, with no hold of any kind over it.
#[test]
fn a_bypassed_bacteria_passes_its_input_through_unchanged() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;

    let mut harness = Harness::new(32);
    track_with_bacteria(
        &mut harness,
        ramp_clip_material(RENDERED),
        &bacteria_patch(&[("band0_filterEnabled", 1.0), ("band0_spectralEnabled", 1.0)]),
    );
    harness.send(GraphCommand::SetBypass(7, true));
    harness.playing();
    let (left, right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let ramp = ramp_clip_material(RENDERED);
    assert_eq!(left, ramp, "a bypassed multi-effect moved the left channel");
    assert_eq!(
        right, ramp,
        "a bypassed multi-effect moved the right channel"
    );
}
