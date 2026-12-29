//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::crust::CRUST_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
// @generated-imports-end

/// The rate every Crust spec here renders at, which is the rate
/// [`Harness::new`] builds its scheduler at. A reference instance built at
/// any other rate runs a different look-ahead window and different attack
/// ramps, and the parity spec below would be comparing two different
/// limiters.
const CRUST_RATE: f32 = 48_000.0;

/// The patch the parity spec below carries, with `style` ahead of
/// `algorithm` as [`CRUST_PATCH_PRECEDENCE`] requires.
///
/// `style` is 2 and `algorithm` is 5, and the two name different
/// limiters: `Algorithm::from_style_index(2)` is `Wall` while
/// `Algorithm::from_index(5)` is `Bus`
/// (`crates/daw-dsp/src/crust/params.rs`). The pair is picked for the one
/// quantity the rest of this patch leaves free to separate them.
/// `release_auto` is off with `release` named outright, so both algorithms
/// release identically; `attack_auto` keeps its default of on, so the
/// attack is the algorithm's own — `Wall` attacks in 0 ms and `Bus` in
/// 0.6 ms, which at this rate is an instant gain step against a 29-sample
/// ramp, well inside the 42-sample budget a 1 ms look-ahead leaves after
/// the true-peak group delay. A body that applies `algorithm` before
/// `style` therefore steps its gain where the reference ramps, and the two
/// renders separate over every one of those ramps.
///
/// `release` is 1 ms rather than a musical figure so the gain is back at
/// unity before the next burst of [`crust_burst_material`] arrives: a
/// release longer than the gap between bursts would hold the gain down
/// across the whole render, leaving exactly one attack to separate the two
/// algorithms instead of one per burst.
///
/// The rest works the limiter hard on [`crust_burst_material`]: 12 dB of
/// input gain over a ceiling 12 dB down puts every burst far above the
/// ceiling, so an equality against the reference is earned by two limiters
/// doing the same work rather than by two pass-throughs agreeing.
const CRUST_PATCH: [(&str, f32); 8] = [
    ("style", 2.0),
    ("gain", 12.0),
    ("ceiling", -12.0),
    ("lookahead", 1.0),
    ("true_peak", 1.0),
    ("release", 1.0),
    ("release_auto", 0.0),
    ("algorithm", 5.0),
];

/// A quiet bed under isolated bursts far over the ceiling.
///
/// What separates two limiter envelopes is what each does while its gain
/// is *moving*, and a signal that is over the ceiling throughout never
/// moves one: the look-ahead detector settles on one required gain and
/// holds it, so two algorithms render the same samples. Each burst here
/// enters the detector's window a look-ahead ahead of leaving the delay
/// line, and it is the bed under that window — pulled down instantly by
/// one attack and over 29 samples by the other — that carries the
/// difference into the output.
fn crust_burst_material(frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let phase = 2.0 * std::f32::consts::PI * 220.0 * frame as f32 / CRUST_RATE;
            let burst = if frame % 160 < 8 { 6.0 } else { 0.0 };
            0.05 * phase.sin() + burst
        })
        .collect()
}

/// One of the limiter's own parameter names, as the mapper resolves it.
fn crust_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// [`CRUST_PATCH`] in the carrier [`PluginCore::crust_with_patch`] takes.
fn crust_patch() -> Vec<(BuiltinParamName, f32)> {
    CRUST_PATCH
        .iter()
        .map(|(name, value)| (crust_name(name), *value))
        .collect()
}

/// A track carrying a ramp clip through a Crust insert, placed the way
/// `commands/graph.rs` places a built-in effect: registered detached with
/// no note store, then spliced at the head of the chain.
fn track_with_crust(
    harness: &mut Harness,
    material: Vec<f32>,
    patch: &[(BuiltinParamName, f32)],
) {
    track_with_material_clip(harness, 1, 101, material);
    harness.send(GraphCommand::AddDetachedEffect(
        7,
        PluginCore::crust_with_patch(CRUST_RATE, patch),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
}

/// A hosted Crust renders the samples the worklet's own `CrustInstance`
/// renders for the same material and the same patch — sample parity
/// against the reference, not merely that both moved.
///
/// [`CRUST_PATCH`] crosses to the reference instance in the order it is
/// written and to the hosted body in the reverse of that order, so parity
/// here only holds if the hosted body's [`CrustBody::load_patch`] brings
/// `style` back to the front through
/// [`BuiltinEffectType::patch_precedence`]. Without that law the reversed
/// record would apply `style` last, and `style` and `algorithm` write the
/// engine's one algorithm slot: the hosted body would limit as `Wall`
/// where the reference limits as `Bus`.
///
/// Both renders carry the same look-ahead delay — the body declares none
/// to the graph, so no compensation moves either of them — which is what
/// lets this be a sample-for-sample equality rather than a correlation.
/// That is also the evidence for the declaration: the hosted output stands
/// exactly where the worklet's does.
///
/// The worklet hands its instance 128 frames at a time — one
/// `AudioWorkletProcessor` render quantum — which is what
/// [`CRUST_RUN_FRAMES`] mirrors. The limiting path is per-sample and its
/// state carries across calls, so the output samples this spec compares
/// cannot show the split; the run size is pinned for the block-scoped
/// meters and the 4096-frame call cap, not for these samples.
#[test]
fn a_hosted_crust_renders_the_worklet_samples_for_the_same_material() {
    use daw_dsp::crust::CrustInstance;

    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    /// The tolerance the two renders are held to. They run the same
    /// arithmetic in the same order, so the figure is headroom against a
    /// future reordering rather than an expected drift.
    const TOLERANCE: f32 = 1e-6;
    /// How far under its input a render has to sit before it counts as
    /// limited. The ceiling is 12 dB down and the bursts reach 6.0, so a
    /// factor of ten is short of what a working limiter delivers and far
    /// beyond anything the look-ahead delay alone could produce — which a
    /// bare "the render is not its input" would have accepted.
    const LIMITED_BY: f32 = 10.0;

    // The hosted body takes the same entries reversed: parity only holds
    // if `CrustBody::load_patch` restores `style` to the front regardless
    // of where the record put it.
    let reversed_patch: Vec<(BuiltinParamName, f32)> =
        crust_patch().into_iter().rev().collect();

    let mut harness = Harness::new(32);
    let material = crust_burst_material(RENDERED);
    track_with_crust(&mut harness, material.clone(), &reversed_patch);
    harness.playing();
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let mut instance = CrustInstance::new(CRUST_RATE);
    for (name, value) in CRUST_PATCH {
        instance.set_param(name, value);
    }
    let mut worklet_left = Vec::with_capacity(RENDERED);
    let mut worklet_right = Vec::with_capacity(RENDERED);
    for block in 0..RENDERED / CRUST_RUN_FRAMES {
        let start = block * CRUST_RUN_FRAMES;
        let run = &material[start..start + CRUST_RUN_FRAMES];
        // Each pointer is written through before the next one is taken:
        // both getters reborrow the instance mutably, so a pointer held
        // across the second call would have been retired by it.
        let input_left = instance.get_input_left_ptr();
        // SAFETY: `CrustInstance::new` sizes every buffer at 4096 frames
        // and no method resizes one, so a run of CRUST_RUN_FRAMES lies
        // inside the allocation the pointer names.
        unsafe { std::slice::from_raw_parts_mut(input_left, CRUST_RUN_FRAMES) }
            .copy_from_slice(run);
        let input_right = instance.get_input_right_ptr();
        // SAFETY: as above, for the instance's other input buffer.
        unsafe { std::slice::from_raw_parts_mut(input_right, CRUST_RUN_FRAMES) }
            .copy_from_slice(run);

        let rendered_left = instance.process(CRUST_RUN_FRAMES as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: both pointers were taken after the render and name the
        // instance's own output buffers, which are 4096 frames long and
        // are never resized; nothing mutates the instance between the
        // render and this copy.
        worklet_left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, CRUST_RUN_FRAMES)
        });
        // SAFETY: `rendered_right` names the instance's separate right
        // output buffer, sized exactly as the left one above and untouched
        // since the render.
        worklet_right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, CRUST_RUN_FRAMES)
        });
    }

    assert!(
        peak(&worklet_left) * LIMITED_BY < peak(&material),
        "the reference render is not limited (peak {} against the material's {}), so an \
         equality against it would pass for a body that limited nothing",
        peak(&worklet_left),
        peak(&material)
    );
    assert!(
        peak(&hosted_left) * LIMITED_BY < peak(&material),
        "the hosted render is not limited (peak {} against the material's {}): the limiter \
         never engaged",
        peak(&hosted_left),
        peak(&material)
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

/// A Crust on the strip, optionally written to after registration, and the
/// master it renders beside the diagnostics that count the write.
fn render_crust_write(
    param: Option<(DeviceParam, f32)>,
) -> (Vec<f32>, ActiveMidiRtDiagnosticsSnapshot) {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;

    let mut harness = Harness::new(32);
    track_with_crust(
        &mut harness,
        crust_burst_material(CALLBACK * CALLBACKS),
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

/// A `SetParam` carrying one of the limiter's own parameter names reaches
/// the body, and is not counted as aimed at the wrong one.
///
/// `ceiling` is the level everything is held under, so a write that
/// reached nothing renders the samples the unwritten body does.
#[test]
fn a_crust_named_write_changes_the_render() {
    let (untouched, untouched_diagnostics) = render_crust_write(None);
    let (with_ceiling, ceiling_diagnostics) = render_crust_write(Some((
        DeviceParam::BuiltinNamed(crust_name("ceiling")),
        -24.0,
    )));

    assert!(
        untouched.iter().any(|sample| *sample != 0.0),
        "the unwritten render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        with_ceiling, untouched,
        "the named write never reached the limiter"
    );
    assert_eq!(
        (
            untouched_diagnostics.unmapped_set_param_calls,
            ceiling_diagnostics.unmapped_set_param_calls,
        ),
        (0, 0),
        "a routed write was counted unrouted"
    );
}

/// A bypassed Crust hands its input on untouched.
///
/// The ramp names its own frame, so a pass that replayed a held block, or
/// one the limiter still ran over, reads as different numbers rather than
/// as the same silence. The body declares no latency, so bypass leaves no
/// dry line to run in its place and the strip is a pass-through outright.
#[test]
fn a_bypassed_crust_passes_its_input_through_unchanged() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 2;
    const RENDERED: usize = CALLBACK * CALLBACKS;

    let mut harness = Harness::new(32);
    track_with_crust(&mut harness, ramp_clip_material(RENDERED), &crust_patch());
    harness.send(GraphCommand::SetBypass(7, true));
    harness.playing();
    let (left, right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let ramp = ramp_clip_material(RENDERED);
    assert_eq!(left, ramp, "a bypassed limiter moved the left channel");
    assert_eq!(right, ramp, "a bypassed limiter moved the right channel");
}

#[cfg(debug_assertions)]
mod alloc_guards;
