//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::diagnostics::ActiveMidiRtDiagnosticsSnapshot;
use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::patch::precedence_first;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
use crate::timeline::TimelineTrack;
// @generated-imports-end

use super::*;

/// A sounding Fermenter, optionally written to first, and the master it
/// renders beside the diagnostics that count the write.
fn render_fermenter_write(
    param: Option<(DeviceParam, f32)>,
) -> (Vec<f32>, ActiveMidiRtDiagnosticsSnapshot) {
    const BLOCK: usize = 128;
    const NOTE_ON: u64 = 0;

    let mut harness = Harness::new(32);
    track_with_fermenter(&mut harness, 1, 7);
    harness.playing();
    if let Some((param, value)) = param {
        harness.send(GraphCommand::SetParam(7, param, value));
    }
    harness.send(schedule_phrase(7, &[(NOTE_ON, 60, true)]));
    let (left, _right) = render_master(&mut harness, BLOCK, 4);
    let diagnostics = midi_diagnostics(&harness);
    (left, diagnostics)
}

/// A `SetParam` carrying one of the Fermenter's own parameter names
/// reaches the instrument, and one carrying a Knead name aimed at a
/// Fermenter is counted unrouted rather than guessed at.
///
/// `cutoff` is the filter cutoff, so a write that reached nothing renders
/// the same samples as the untouched instance.
#[test]
fn a_fermenter_named_write_changes_the_render_and_a_knead_name_counts_unrouted() {
    let (untouched, untouched_diagnostics) = render_fermenter_write(None);
    let (with_cutoff, cutoff_diagnostics) =
        render_fermenter_write(Some((fermenter_param("cutoff"), 0.2)));
    let (_, knead_name_diagnostics) =
        render_fermenter_write(Some((DeviceParam::ShiftSemitones, 3.0)));

    assert!(
        untouched.iter().any(|sample| *sample != 0.0),
        "the untouched render is silent, so a difference against it proves nothing"
    );
    assert_ne!(
        with_cutoff, untouched,
        "the named write never reached the instrument"
    );
    assert_eq!(
        (
            untouched_diagnostics.unmapped_set_param_calls,
            cutoff_diagnostics.unmapped_set_param_calls,
        ),
        (0, 0),
        "a routed write was counted unrouted"
    );
    assert_eq!(
        knead_name_diagnostics.unmapped_set_param_calls, 1,
        "a knead parameter name aimed at a Fermenter must be counted, not guessed at"
    );
}

/// A well-shaped name the instrument has no parameter for changes nothing
/// and is still routed.
///
/// The engine keeps no copy of the instrument's table, so this is the
/// instrument's own silent no-op — the same answer the web worklet gives
/// the same key. Counting it unrouted would claim the address reached the
/// wrong body, which is a different fault with a different repair.
#[test]
fn a_fermenter_write_naming_no_parameter_of_the_instrument_is_a_silent_no_op() {
    let (untouched, untouched_diagnostics) = render_fermenter_write(None);
    let (unknown, unknown_diagnostics) =
        render_fermenter_write(Some((fermenter_param("no_such_param"), 0.2)));

    assert!(
        untouched.iter().any(|sample| *sample != 0.0),
        "the untouched render is silent, so an agreement with it proves nothing"
    );
    assert_eq!(
        unknown, untouched,
        "a name the instrument has no parameter for moved the render"
    );
    assert_eq!(
        unknown_diagnostics.unmapped_set_param_calls,
        untouched_diagnostics.unmapped_set_param_calls,
        "a write the body accepted was counted as aimed at the wrong body"
    );
}

/// A cutoff far from the instrument's own default, so a write that landed
/// on the wrong layer is a different signal rather than a rounding of the
/// same one.
const PATCHED_CUTOFF: f32 = 200.0;

/// The layer count the patches below widen the instrument to, and the
/// layer they then select — which is the first one *past* that count.
///
/// The selection has to sit outside the rendered set for a spec to
/// observe which layer a write reached at all: the instrument builds
/// every layer identically, so while two layers both render, writing the
/// cutoff to one or to the other sums to the very same signal and no
/// ordering could be told apart. Selected outside it, the write is
/// inaudible when it is routed and audible when it lands on layer 0
/// instead — and the count itself stays observable, because widening to
/// two layers is what tells these renders from the unpatched one.
const RENDERED_LAYERS: f32 = 2.0;

const SELECTED_LAYER: f32 = 2.0;

/// Render a Fermenter built with `patch`, sounding one note from the top
/// of the render.
fn render_fermenter_patch(patch: &[(BuiltinParamName, f32)]) -> Vec<f32> {
    render_fermenter_patch_then_write(patch, None)
}

/// The same render, with `write` sent to the instance through the ordinary
/// `SetParam` path after the patch and before anything is rendered.
fn render_fermenter_patch_then_write(
    patch: &[(BuiltinParamName, f32)],
    write: Option<(DeviceParam, f32)>,
) -> Vec<f32> {
    let mut harness = Harness::new(32);
    track_with_patched_fermenter(&mut harness, 1, 7, patch);
    harness.playing();
    if let Some((param, value)) = write {
        harness.send(GraphCommand::SetParam(7, param, value));
    }
    harness.send(schedule_phrase(7, &[(0, 60, true)]));
    render_master(&mut harness, FERMENTER_PATCH_BLOCK, 4).0
}

const FERMENTER_PATCH_BLOCK: usize = 128;

/// The same render over an instance the spec wrote itself, one
/// `set_param` at a time in the order given — the instrument's own path,
/// and so an oracle independent of how a patch is ordered.
fn render_fermenter_writes(writes: &[(&str, f32)]) -> Vec<f32> {
    let mut core = PluginCore::fermenter_with_patch(FERMENTER_RATE, &[]);
    if let PluginCore::Fermenter(body) = &mut core {
        for (name, value) in writes {
            body.set_param(name, *value);
        }
    }

    let mut harness = Harness::new(32);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddDetachedEffect(
        7,
        core,
        Some(MidiNoteStore::new()),
    ));
    harness.send(insert_track_device(1, generator(7), 0));
    harness.playing();
    harness.send(schedule_phrase(7, &[(0, 60, true)]));
    render_master(&mut harness, FERMENTER_PATCH_BLOCK, 4).0
}

/// A patch routes its own writes to the layer it selects, whatever order
/// its entries arrive in.
///
/// A patch is an unordered record control-side, so the mapper cannot
/// choose where the layer-management keys sit in it — here they sit after
/// the write they route. The oracle is the instrument's own `set_param`,
/// called in routing-first order; the old order is rendered beside it, so
/// a spec that agreed with both would be observing nothing.
#[test]
fn a_fermenter_patch_routes_its_writes_to_the_layer_it_selects() {
    let cutoff = fermenter_name("cutoff");
    let active_layer = fermenter_name("active_layer");
    let num_layers = fermenter_name("num_layers");

    let patched = render_fermenter_patch(&[
        (cutoff, PATCHED_CUTOFF),
        (active_layer, SELECTED_LAYER),
        (num_layers, RENDERED_LAYERS),
    ]);
    let routing_first = render_fermenter_writes(&[
        ("num_layers", RENDERED_LAYERS),
        ("active_layer", SELECTED_LAYER),
        ("cutoff", PATCHED_CUTOFF),
    ]);
    let writes_first = render_fermenter_writes(&[
        ("cutoff", PATCHED_CUTOFF),
        ("num_layers", RENDERED_LAYERS),
        ("active_layer", SELECTED_LAYER),
    ]);

    assert!(
        routing_first.iter().any(|sample| *sample != 0.0),
        "the reference render is silent, so an agreement with it proves nothing"
    );
    assert_ne!(
        routing_first, writes_first,
        "the two orders render the same signal, so this spec cannot tell them apart"
    );
    assert_eq!(
        patched, routing_first,
        "the patch wrote the cutoff to a different layer from the one it selects"
    );
}

/// A live `SetParam` after a patch lands on the layer the patch selected.
///
/// The instance keeps that selection, and every later write is routed by
/// it. A patch that selected its layer after writing would therefore
/// leave its own writes on one layer and every live write on another,
/// with the producer believing both landed together.
#[test]
fn a_live_write_after_a_patch_lands_on_the_layer_the_patch_selected() {
    let cutoff = fermenter_name("cutoff");
    let active_layer = fermenter_name("active_layer");
    let num_layers = fermenter_name("num_layers");
    let selection = [
        (num_layers, RENDERED_LAYERS),
        (active_layer, SELECTED_LAYER),
    ];

    let carried_by_the_patch = render_fermenter_patch(&[
        (cutoff, PATCHED_CUTOFF),
        (num_layers, RENDERED_LAYERS),
        (active_layer, SELECTED_LAYER),
    ]);
    let written_live = render_fermenter_patch_then_write(
        &selection,
        Some((fermenter_param("cutoff"), PATCHED_CUTOFF)),
    );

    assert!(
        carried_by_the_patch.iter().any(|sample| *sample != 0.0),
        "the patched render is silent, so an agreement with it proves nothing"
    );
    assert_eq!(
        written_live, carried_by_the_patch,
        "the live write reached a different layer from the one the patch wrote to"
    );
}

/// The name a `&str` patch entry carries, for [`precedence_first`]'s own
/// unit spec below — a plain function pointer rather than a closure,
/// because the signature it takes is `fn(&T) -> Option<&str>`.
fn plain_str_name<'a>(name: &'a &'a str) -> Option<&'a str> {
    Some(name)
}

/// [`precedence_first`] yields every entry naming a law key, in law
/// order, before every entry whose name is not in the law — and a key
/// repeated in the patch is not merged, each repeat kept in patch order.
#[test]
fn precedence_first_yields_the_law_keys_in_law_order_then_the_rest_in_patch_order() {
    let patch: [(&str, f32); 5] = [("c", 1.0), ("a", 2.0), ("b", 3.0), ("a", 4.0), ("d", 5.0)];

    let ordered: Vec<(&str, f32)> =
        precedence_first(&patch, plain_str_name, &["b", "a"]).collect();

    assert_eq!(
        ordered,
        vec![("b", 3.0), ("a", 2.0), ("a", 4.0), ("c", 1.0), ("d", 5.0)]
    );
}
