//! Shared fixtures for the owning module.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
// @generated-imports-end

/// The rate every Grinder spec here renders at, which is the rate
/// [`Harness::new`] builds its scheduler at. A reference instance built at
/// any other rate runs different filter coefficients throughout the
/// chain, and the parity spec below would be comparing two different
/// amps.
pub(in crate::scheduler) const GRINDER_RATE: f32 = 48_000.0;

/// The patch the parity spec below carries, with `neuralEnabled` ahead of
/// `engineMode` as [`GRINDER_PATCH_PRECEDENCE`] requires.
///
/// `neuralEnabled` is 0.0 (Circuit) and `engineMode` is 1.0 (Capture), and
/// the two name different signal paths: Capture mode skips the circuit
/// preamp and tone stack outright (`engine.rs`), audible on any material,
/// unlike the Hybrid/Circuit pair the mode selector can also produce,
/// where Hybrid with no model loaded is neural-bypassed and sounds
/// identical to Circuit (`neural.rs`) — not a discriminating pair. A body
/// that applies `engineMode` before `neuralEnabled` renders through the
/// circuit preamp and tone stack where the reference bypasses them
/// outright, so the two renders separate on every sample the preamp
/// touches.
///
/// The rest works the amp: `gain`, `master`, `bass`, `treble` and
/// `presence` push the preamp and tone stack away from unity, `cabEnabled`
/// engages the cabinet convolver, and `outputGain` is left at 0 dB so the
/// comparison below is not just a level match.
pub(in crate::scheduler) const GRINDER_PATCH: [(&str, f32); 9] = [
    ("neuralEnabled", 0.0),
    ("engineMode", 1.0),
    ("gain", 8.0),
    ("master", 6.0),
    ("bass", 5.0),
    ("treble", 7.0),
    ("presence", 6.0),
    ("cabEnabled", 1.0),
    ("outputGain", 0.0),
];

/// A decaying two-partial guitar-like burst that drives the preamp.
///
/// A fundamental and its octave partial, enveloped by a decaying
/// exponential so the material sweeps a range of levels rather than
/// sitting at one — what separates the preamp of two engine modes is how
/// each responds across that range, not a single held level. The two
/// partials sum to at most 1.5 at the envelope's peak; scaled down by a
/// third, the burst itself peaks at 0.5.
pub(in crate::scheduler) fn grinder_burst_material(frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let t = frame as f32 / GRINDER_RATE;
            let decay = (-3.0 * t).exp();
            let fundamental = (2.0 * std::f32::consts::PI * 110.0 * t).sin();
            let octave = 0.5 * (2.0 * std::f32::consts::PI * 220.0 * t).sin();
            decay * (fundamental + octave) / 3.0
        })
        .collect()
}

/// One of the amp's own parameter names, as the mapper resolves it.
pub(in crate::scheduler) fn grinder_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// [`GRINDER_PATCH`] in the carrier [`PluginCore::grinder_with_patch`]
/// takes.
pub(in crate::scheduler) fn grinder_patch() -> Vec<(BuiltinParamName, f32)> {
    GRINDER_PATCH
        .iter()
        .map(|(name, value)| (grinder_name(name), *value))
        .collect()
}

/// A track carrying a clip through a Grinder insert, placed the way
/// `commands/graph.rs` places a built-in effect: registered detached with
/// no note store, then spliced at the head of the chain.
pub(in crate::scheduler) fn track_with_grinder(
    harness: &mut Harness,
    material: Vec<f32>,
    patch: &[(BuiltinParamName, f32)],
) {
    track_with_material_clip(harness, 1, 101, material);
    harness.send(GraphCommand::AddDetachedEffect(
        7,
        PluginCore::grinder_with_patch(GRINDER_RATE, patch),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
}

pub(in crate::scheduler) static NATIVE_GRINDER_TEST: std::sync::Mutex<()> =
    std::sync::Mutex::new(());
