//! Shared fixtures for the owning module.

// @generated-imports-begin
use std::sync::Arc;

use crate::midi::note_store::MidiNoteStore;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::fermenter::FermenterTelemetry;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// The same strip built through the door the mapper uses, keeping the
/// telemetry handle the core hands back before the body crosses the ring.
pub(in crate::scheduler) fn track_with_telemetry_fermenter(
    harness: &mut Harness,
    track_id: usize,
    effect_id: usize,
    patch: &[(BuiltinParamName, f32)],
) -> Arc<FermenterTelemetry> {
    let core = PluginCore::fermenter_with_patch(FERMENTER_RATE, patch);
    let telemetry = core
        .fermenter_telemetry()
        .expect("a fermenter core publishes a telemetry channel");
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(track_id)));
    harness.send(GraphCommand::AddDetachedEffect(
        effect_id,
        core,
        Some(MidiNoteStore::new()),
    ));
    harness.send(insert_track_device(track_id, generator(effect_id), 0));
    telemetry
}

/// One of the instrument's own parameter names, as the mapper resolves it.
pub(in crate::scheduler) fn fermenter_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// The address a `SetParam` carries for one of the instrument's own
/// parameters.
pub(in crate::scheduler) fn fermenter_param(name: &str) -> DeviceParam {
    DeviceParam::BuiltinNamed(fermenter_name(name))
}
