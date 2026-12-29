//! Shared fixtures for the owning module.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::effects::bacteria::BacteriaBody;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The rate every Bacteria spec here builds its body at, which is the
/// rate [`Harness::new`] builds its scheduler at. Every filter
/// coefficient, crossover corner, grain length and codec frame in the
/// engine is derived from it, so a body built at another rate is a
/// different device.
pub(in crate::scheduler) const BACTERIA_RATE: f32 = 48_000.0;

/// One of the multi-effect's own parameter names, as the mapper resolves
/// it.
pub(in crate::scheduler) fn bacteria_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// Engine-spelled Bacteria names in the carrier
/// [`PluginCore::bacteria_with_patch`] takes.
pub(in crate::scheduler) fn bacteria_patch(
    entries: &[(&str, f32)],
) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| (bacteria_name(name), *value))
        .collect()
}

/// The body [`PluginCore::bacteria_with_patch`] built, unwrapped so a spec
/// can render through it directly.
pub(in crate::scheduler) fn bacteria_body(patch: &[(BuiltinParamName, f32)]) -> Box<BacteriaBody> {
    bacteria_body_with_assignments(patch, &[])
}

/// [`bacteria_body`], carrying an opening modulation-assignment table.
///
/// Separate from [`bacteria_body`] rather than a default parameter — Rust
/// has none — so every existing call keeps reading as "no routing" while
/// a spec that needs one row or several can still build through the same
/// carrier `commands/graph.rs` builds through.
pub(in crate::scheduler) fn bacteria_body_with_assignments(
    patch: &[(BuiltinParamName, f32)],
    assignments: &[(u8, u16, f32)],
) -> Box<BacteriaBody> {
    let PluginCore::Bacteria(body) =
        PluginCore::bacteria_with_patch(BACTERIA_RATE, patch, assignments)
    else {
        unreachable!("bacteria_with_patch builds the bacteria variant");
    };
    body
}

/// A decaying two-partial burst inside unity, `frames` long — the same
/// material shape the Grinder specs above use, kept inside unity because
/// a multi-effect's waveshaper, codec and convolver all saturate on a
/// signal the amp specs' index ramp would hand them.
pub(in crate::scheduler) fn bacteria_burst_material(frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let t = frame as f32 / BACTERIA_RATE;
            let decay = (-2.0 * t).exp();
            let fundamental = (2.0 * std::f32::consts::PI * 220.0 * t).sin();
            let partial = 0.5 * (2.0 * std::f32::consts::PI * 1_100.0 * t).sin();
            decay * (fundamental + partial) / 3.0
        })
        .collect()
}

/// `material` rendered through `body` in one call, both channels fed the
/// same signal.
pub(in crate::scheduler) fn bacteria_render(body: &mut BacteriaBody, material: &[f32]) -> Vec<f32> {
    let mut left = material.to_vec();
    let mut right = material.to_vec();
    body.process(&mut left, &mut right);
    left
}

/// A track carrying a clip through a Bacteria insert, placed the way
/// `commands/graph.rs` places a built-in effect: registered detached with
/// no note store, then spliced at the head of the chain.
pub(in crate::scheduler) fn track_with_bacteria(
    harness: &mut Harness,
    material: Vec<f32>,
    patch: &[(BuiltinParamName, f32)],
) {
    track_with_material_clip(harness, 1, 101, material);
    harness.send(GraphCommand::AddDetachedEffect(
        7,
        PluginCore::bacteria_with_patch(BACTERIA_RATE, patch, &[]),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
}

/// A Bacteria placed the way `commands/graph.rs` places one: registered
/// detached, its opening figure declared with no dry line, then spliced at
/// the head of a track's chain.
///
/// The declared figure is checked against the body's own reading, so a
/// spec's pinned literal cannot drift away from what the engine reports
/// for the same patch.
pub(in crate::scheduler) fn declare_bacteria_on_track(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    patch: &[(&str, f32)],
    latency_frames: usize,
) {
    let core = PluginCore::bacteria_with_patch(BACTERIA_RATE, &bacteria_patch(patch), &[]);
    assert_eq!(
        core.declared_latency_frames(),
        Some(latency_frames),
        "the fixture declares the figure the body really reports"
    );
    harness.send(GraphCommand::AddDetachedEffect(effect_id, core, None));
    harness.send(GraphCommand::SetEffectLatency {
        effect_id,
        latency_frames,
        dry_delay: None,
    });
    harness.send(insert_track_device(track_id, effect(effect_id), 0));
}

/// A silent strip carrying a declared Bacteria, beside which another
/// strip's arrival is readable as exact numbers.
///
/// The strip holds no clip, so the mix is whatever the *other* strips
/// deliver — which is what a compensation claim is about: the graph holds
/// every route meeting this strip back by the figure this device declares.
/// A strip rendering the multi-effect's own material could not be read that
/// way, and it cannot be bypassed into a plain dry line either, now that a
/// bypassed body declares nothing. Bacteria over silence is silence, so the
/// insert contributes nothing to the sum on either footing.
pub(in crate::scheduler) fn silent_track_declaring_bacteria(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    patch: &[(&str, f32)],
    latency_frames: usize,
) {
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    declare_bacteria_on_track(harness, track_id, effect_id, patch, latency_frames);
}

/// One of the multi-effect's names in the carrier a `SetParam` travels in.
pub(in crate::scheduler) fn bacteria_write(name: &str) -> DeviceParam {
    DeviceParam::BuiltinNamed(bacteria_name(name))
}
