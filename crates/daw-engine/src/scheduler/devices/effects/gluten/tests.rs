//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::gluten::GLUTEN_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
// @generated-imports-end

/// The rate every Gluten spec here renders at, which is the rate
/// [`Harness::new`] builds its scheduler at. A reference instance built at
/// any other rate runs different ballistics and the parity spec below
/// would be comparing two different compressors.
const GLUTEN_RATE: f32 = 48_000.0;

/// The patch the parity spec below carries, in precedence order — the
/// order [`GLUTEN_MACRO_KEYS`] names and the web host applies a
/// device's record in.
///
/// The macros come first, and each names a value that would
/// otherwise land nowhere near the explicit entries behind it: `style`
/// (Glue) and `amount` (50%) both write `threshold` and `ratio` far
/// short of the direct entries' -30 dB / 8:1, so a body that fails to
/// bring the macros to the front settles at whichever of the three
/// wrote `threshold`/`ratio` last. The direct entries are chosen to work
/// the compressor hard on the ramp it is handed: a threshold far under
/// the material with a high ratio and a fast attack means the output is
/// nowhere near the input, so an equality against the reference is
/// earned rather than an agreement between two pass-throughs.
///
/// `topology` is 2 (the FET compressor) rather than 0: `style`'s Glue
/// preset ahead of it selects the VCA, so a body that lands `topology`
/// before `style` — the order this law replaced (#4709) — leaves the VCA
/// engaged while the reference runs the FET, rendering a different
/// compressor entirely — making the order among the three
/// macros audible here, not only in the mapper's own batch spec
/// (`set_device_parameters_routes_a_gluten_batch_macros_first`).
const GLUTEN_PATCH: [(&str, f32); 8] = [
    ("style", 0.0),
    ("topology", 2.0),
    ("amount", 50.0),
    ("threshold", -30.0),
    ("ratio", 8.0),
    ("attack", 0.1),
    ("release", 20.0),
    ("makeup", 0.0),
];

/// One of the compressor's own parameter names, as the mapper resolves it.
fn gluten_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// [`GLUTEN_PATCH`] in the carrier [`PluginCore::gluten_with_patch`] takes.
fn gluten_patch() -> Vec<(BuiltinParamName, f32)> {
    GLUTEN_PATCH
        .iter()
        .map(|(name, value)| (gluten_name(name), *value))
        .collect()
}

/// A track carrying a ramp clip through a Gluten insert, placed the way
/// `commands/graph.rs` places a built-in effect: registered detached with
/// no note store, then spliced at the head of the chain.
fn track_with_gluten(harness: &mut Harness, frames: usize, patch: &[(BuiltinParamName, f32)]) {
    track_with_ramp_clip(harness, 1, 101, frames);
    harness.send(GraphCommand::AddDetachedEffect(
        7,
        PluginCore::gluten_with_patch(GLUTEN_RATE, patch),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
}

/// A hosted Gluten renders the samples the worklet's own
/// `GlutenInstance` renders for the same material and the same patch —
/// sample parity against the reference, not merely that both moved.
///
/// [`GLUTEN_PATCH`] crosses to the reference instance in precedence
/// order and to the hosted body in the reverse of that order, so parity
/// here only holds if the hosted body's [`GlutenBody::load_patch`]
/// brings `style`, `topology`, `amount` and `vca_type` back to the front
/// through
/// [`BuiltinEffectType::patch_precedence`]. Without that law, the
/// reversed record would apply `style` after `amount` and after the
/// patch's own `threshold`/`ratio` entries, and `style` rewrites both on
/// its own topology — the compressor would settle at Glue's -18 dB
/// threshold and 4:1 ratio rather than the -30 dB / 8:1 the patch
/// actually names. `topology` selects the FET compressor precisely so
/// the macro order itself is visible: with the law, `style` lands first
/// and the explicit `topology` behind it wins, leaving the FET engaged;
/// a body that lands `topology` before `style` lets Glue's VCA stand
/// instead and renders a different compressor entirely, not
/// merely different ballistics on the same one.
///
/// The worklet hands its instance 128 frames at a time — one
/// `AudioWorkletProcessor` render quantum — because
/// `GlutenEngine::process_block` keeps block-scoped meter state (the
/// gain-reduction history ring, the per-block crest and correlation
/// accumulators) that only advances correctly at that granularity. The
/// output samples this spec compares cannot show that state, so the run
/// split itself is not what this spec pins.
#[test]
fn a_hosted_gluten_renders_the_worklet_samples_for_the_same_material() {
    use daw_dsp::gluten::GlutenInstance;

    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    /// The tolerance the two renders are held to. They run the same
    /// arithmetic in the same order, so the figure is headroom against a
    /// future reordering rather than an expected drift.
    const TOLERANCE: f32 = 1e-6;

    // The hosted body takes the same entries reversed: parity only
    // holds if `GlutenBody::load_patch` restores the macros to the
    // front regardless of where the record put them.
    let reversed_patch: Vec<(BuiltinParamName, f32)> =
        gluten_patch().into_iter().rev().collect();

    let mut harness = Harness::new(32);
    track_with_gluten(&mut harness, RENDERED, &reversed_patch);
    harness.playing();
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let ramp = ramp_clip_material(RENDERED);
    let mut instance = GlutenInstance::new(GLUTEN_RATE);
    for (name, value) in GLUTEN_PATCH {
        instance.set_param(name, value);
    }
    let mut worklet_left = Vec::with_capacity(RENDERED);
    let mut worklet_right = Vec::with_capacity(RENDERED);
    for block in 0..RENDERED / GLUTEN_RUN_FRAMES {
        let start = block * GLUTEN_RUN_FRAMES;
        let run = &ramp[start..start + GLUTEN_RUN_FRAMES];
        // Each pointer is written through before the next one is taken:
        // both getters reborrow the instance mutably, so a pointer held
        // across the second call would have been retired by it.
        let input_left = instance.get_input_left_ptr();
        // SAFETY: `GlutenInstance::new` sizes every buffer at 4096 frames
        // and no method resizes one, so a run of GLUTEN_RUN_FRAMES lies
        // inside the allocation the pointer names.
        unsafe { std::slice::from_raw_parts_mut(input_left, GLUTEN_RUN_FRAMES) }
            .copy_from_slice(run);
        let input_right = instance.get_input_right_ptr();
        // SAFETY: as above, for the instance's other input buffer.
        unsafe { std::slice::from_raw_parts_mut(input_right, GLUTEN_RUN_FRAMES) }
            .copy_from_slice(run);

        let rendered_left = instance.process(GLUTEN_RUN_FRAMES as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: both pointers were taken after the render and name the
        // instance's own output buffers, which are 4096 frames long and
        // are never resized; nothing mutates the instance between the
        // render and this copy.
        worklet_left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, GLUTEN_RUN_FRAMES)
        });
        // SAFETY: `rendered_right` names the instance's separate right
        // output buffer, sized exactly as the left one above and untouched
        // since the render.
        worklet_right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, GLUTEN_RUN_FRAMES)
        });
    }

    assert!(
        max_abs_difference(&worklet_left, &ramp) > TOLERANCE,
        "the reference render is its own input, so an equality against it would pass \
         for a body that compressed nothing"
    );
    assert!(
        max_abs_difference(&hosted_left, &ramp) > TOLERANCE,
        "the hosted render is its own input: the compressor never engaged"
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

/// A Gluten on the strip, optionally written to after registration, and
/// the master it renders beside the diagnostics that count the write.
fn render_gluten_write(
    param: Option<(DeviceParam, f32)>,
) -> (Vec<f32>, ActiveMidiRtDiagnosticsSnapshot) {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;

    let mut harness = Harness::new(32);
    track_with_gluten(&mut harness, CALLBACK * CALLBACKS, &[]);
    if let Some((param, value)) = param {
        harness.send(GraphCommand::SetParam(7, param, value));
    }
    harness.playing();
    let (left, _right) = render_master(&mut harness, CALLBACK, CALLBACKS);
    let diagnostics = midi_diagnostics(&harness);
    (left, diagnostics)
}

/// A `SetParam` carrying one of the compressor's own parameter names
/// reaches the body, and is not counted as aimed at the wrong one.
///
/// `threshold` is where compression starts, so a write that reached
/// nothing renders the samples the unwritten body does.
#[test]
fn a_gluten_named_write_changes_the_render() {
    let (untouched, untouched_diagnostics) = render_gluten_write(None);
    let (with_threshold, threshold_diagnostics) = render_gluten_write(Some((
        DeviceParam::BuiltinNamed(gluten_name("threshold")),
        -40.0,
    )));

    assert!(
        untouched.iter().any(|sample| *sample != 0.0),
        "the unwritten render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        with_threshold, untouched,
        "the named write never reached the compressor"
    );
    assert_eq!(
        (
            untouched_diagnostics.unmapped_set_param_calls,
            threshold_diagnostics.unmapped_set_param_calls,
        ),
        (0, 0),
        "a routed write was counted unrouted"
    );
}

/// A bypassed Gluten hands its input on untouched.
///
/// The ramp names its own frame, so a pass that replayed a held block, or
/// one the compressor still ran over, reads as different numbers rather
/// than as the same silence.
#[test]
fn a_bypassed_gluten_passes_its_input_through_unchanged() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;

    let mut harness = Harness::new(32);
    track_with_gluten(&mut harness, RENDERED, &gluten_patch());
    harness.send(GraphCommand::SetBypass(7, true));
    harness.playing();
    let (left, right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let ramp = ramp_clip_material(RENDERED);
    assert_eq!(left, ramp, "a bypassed compressor moved the left channel");
    assert_eq!(right, ramp, "a bypassed compressor moved the right channel");
}

#[cfg(debug_assertions)]
mod alloc_guards;
