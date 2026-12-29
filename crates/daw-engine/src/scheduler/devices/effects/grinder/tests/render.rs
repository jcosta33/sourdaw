//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::grinder::GRINDER_RUN_FRAMES;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
// @generated-imports-end

use super::*;

/// A hosted Grinder renders the samples the worklet's own
/// `GrinderInstance` renders for the same material and the same patch —
/// sample parity against the reference, not merely that both moved.
///
/// [`GRINDER_PATCH`] crosses to the reference instance in the order it is
/// written and to the hosted body in the reverse of that order, so parity
/// here only holds if the hosted body's [`GrinderBody::load_patch`]
/// brings `neuralEnabled` back to the front through
/// [`BuiltinEffectType::patch_precedence`]. Without that law the reversed
/// record would apply `neuralEnabled` last, and `neuralEnabled` and
/// `engineMode` write the engine's one `engine_mode` slot: the hosted
/// body would run in Circuit where the reference runs in Capture, with
/// the circuit preamp and tone stack engaged on one side and skipped on
/// the other.
///
/// Both renders carry the same (zero) latency — the body declares none to
/// the graph, so no compensation moves either of them — which is what
/// lets this be a sample-for-sample equality rather than a correlation.
///
/// The worklet hands its instance 128 frames at a time — one
/// `AudioWorkletProcessor` render quantum — which is what
/// [`GRINDER_RUN_FRAMES`] mirrors. `GrinderEngine::process_block` carries
/// no block-scoped state, so the output samples this spec compares cannot
/// show the split; the run size is pinned to match the sanitize boundary,
/// not for these samples.
#[test]
fn a_hosted_grinder_renders_the_worklet_samples_for_the_same_material() {
    use daw_dsp::grinder::GrinderInstance;

    const RENDERED: usize = 4096;
    const CALLBACK: usize = 512;
    const CALLBACKS: usize = RENDERED / CALLBACK;
    /// The tolerance the two renders are held to. They run the same
    /// arithmetic in the same order, so the figure is headroom against a
    /// future reordering rather than an expected drift.
    const TOLERANCE: f32 = 1e-6;

    // The hosted body takes the same entries reversed: parity only holds
    // if `GrinderBody::load_patch` restores `neuralEnabled` to the front
    // regardless of where the record put it.
    let reversed_patch: Vec<(BuiltinParamName, f32)> =
        grinder_patch().into_iter().rev().collect();

    let mut harness = Harness::new(32);
    let material = grinder_burst_material(RENDERED);
    track_with_grinder(&mut harness, material.clone(), &reversed_patch);
    harness.playing();
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let mut instance = GrinderInstance::new(GRINDER_RATE);
    for (name, value) in GRINDER_PATCH {
        instance.set_param(name, value);
    }
    let mut worklet_left = Vec::with_capacity(RENDERED);
    let mut worklet_right = Vec::with_capacity(RENDERED);
    for block in 0..RENDERED / GRINDER_RUN_FRAMES {
        let start = block * GRINDER_RUN_FRAMES;
        let run = &material[start..start + GRINDER_RUN_FRAMES];
        // Each pointer is written through before the next one is taken:
        // both getters reborrow the instance mutably, so a pointer held
        // across the second call would have been retired by it.
        let input_left = instance.get_input_left_ptr();
        // SAFETY: `GrinderInstance::new` sizes every buffer at
        // `MAX_GRINDER_BLOCK_SIZE` (2048) frames and no method resizes
        // one, so a run of GRINDER_RUN_FRAMES lies inside the allocation
        // the pointer names.
        unsafe { std::slice::from_raw_parts_mut(input_left, GRINDER_RUN_FRAMES) }
            .copy_from_slice(run);
        let input_right = instance.get_input_right_ptr();
        // SAFETY: as above, for the instance's other input buffer.
        unsafe { std::slice::from_raw_parts_mut(input_right, GRINDER_RUN_FRAMES) }
            .copy_from_slice(run);

        let rendered_left = instance.process(GRINDER_RUN_FRAMES as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: both pointers were taken after the render and name the
        // instance's own output buffers, which are `MAX_GRINDER_BLOCK_SIZE`
        // frames long and are never resized; nothing mutates the instance
        // between the render and this copy.
        worklet_left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, GRINDER_RUN_FRAMES)
        });
        // SAFETY: `rendered_right` names the instance's separate right
        // output buffer, sized exactly as the left one above and untouched
        // since the render.
        worklet_right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, GRINDER_RUN_FRAMES)
        });
    }

    assert!(
        !worklet_left
            .iter()
            .zip(&material)
            .all(|(rendered, input)| rendered == input),
        "the reference render is its own input, so an equality against it would pass for a \
         body that ran nothing"
    );
    assert!(
        !hosted_left
            .iter()
            .zip(&material)
            .all(|(rendered, input)| rendered == input),
        "the hosted render is its own input: the amp never ran"
    );
    assert!(
        max_abs_difference(&hosted_left, &worklet_left) <= TOLERANCE,
        "the hosted body's left channel is not the signal the worklet renders \
         (largest difference {})",
        max_abs_difference(&hosted_left, &worklet_left)
    );
    assert!(
        max_abs_difference(&hosted_right, &worklet_right) <= TOLERANCE,
        "the hosted body's right channel is not the signal the worklet renders \
         (largest difference {})",
        max_abs_difference(&hosted_right, &worklet_right)
    );
}

/// A Grinder on the strip, optionally written to after registration, and
/// the master it renders beside the diagnostics that count the write.
fn render_grinder_write(
    param: Option<(DeviceParam, f32)>,
) -> (Vec<f32>, ActiveMidiRtDiagnosticsSnapshot) {
    const CALLBACK: usize = 512;
    const CALLBACKS: usize = 8;

    let mut harness = Harness::new(32);
    track_with_grinder(
        &mut harness,
        grinder_burst_material(CALLBACK * CALLBACKS),
        &[],
    );
    if let Some((param, value)) = param {
        harness.send(GraphCommand::SetParam(7, param, value));
    }
    harness.playing();
    let (left, _right) = render_master(&mut harness, CALLBACK, CALLBACKS);
    let diagnostics = midi_diagnostics(&harness);
    (left, diagnostics)
}

/// A `SetParam` reaches the amp whether the name resolves through the
/// automatable-parameter table or through a literal `set_param` arm, and
/// neither write is counted as aimed at the wrong body.
///
/// `gain` is one of the eleven names `GrinderEngine::set_param` resolves
/// through `set_automatable_param` before the literal match ever runs;
/// `cabEnabled` is one of the sixty-seven literal arms reached only once
/// that lookup misses. A descriptor write means what the panel promises
/// only if both paths actually reach the engine.
#[test]
fn a_grinder_named_write_changes_the_render() {
    let (untouched, untouched_diagnostics) = render_grinder_write(None);
    let (with_gain, gain_diagnostics) =
        render_grinder_write(Some((DeviceParam::BuiltinNamed(grinder_name("gain")), 9.5)));
    let (with_cab_disabled, cab_diagnostics) = render_grinder_write(Some((
        DeviceParam::BuiltinNamed(grinder_name("cabEnabled")),
        0.0,
    )));

    assert!(
        untouched.iter().any(|sample| *sample != 0.0),
        "the unwritten render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        with_gain, untouched,
        "the automatable-path write never reached the amp"
    );
    assert_ne!(
        with_cab_disabled, untouched,
        "the literal-arm write never reached the amp"
    );
    assert_eq!(
        (
            untouched_diagnostics.unmapped_set_param_calls,
            gain_diagnostics.unmapped_set_param_calls,
            cab_diagnostics.unmapped_set_param_calls,
        ),
        (0, 0, 0),
        "a routed write was counted unrouted"
    );
}

/// A bypassed Grinder hands its input on untouched.
///
/// The ramp names its own frame, so a pass that replayed a held block, or
/// one the amp still ran over, reads as different numbers rather than as
/// the same silence. The body declares no latency, so bypass leaves no
/// dry line to run in its place and the strip is a pass-through outright.
#[test]
fn a_bypassed_grinder_passes_its_input_through_unchanged() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;

    let mut harness = Harness::new(32);
    track_with_grinder(&mut harness, ramp_clip_material(RENDERED), &grinder_patch());
    harness.send(GraphCommand::SetBypass(7, true));
    harness.playing();
    let (left, right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let ramp = ramp_clip_material(RENDERED);
    assert_eq!(left, ramp, "a bypassed amp moved the left channel");
    assert_eq!(right, ramp, "a bypassed amp moved the right channel");
}
