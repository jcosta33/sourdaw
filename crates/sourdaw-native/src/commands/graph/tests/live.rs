mod dormant;

pub(super) mod preparation;

mod prepared_loop;

mod request;

use crate::commands::graph::device::*;
use crate::commands::graph::live::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    map_bound_batch, map_unbound_batch, replacing_batch, sample_pool,
};
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;

/// What `projectLiveGraphTopology` builds for a session holding one soloed
/// track — carrying a hosted plugin and a built-in — one send bus, and one
/// track the solo is gating.
///
/// The routes are the ones a default session really produces, not the
/// simplest ones that map: every added track's stored output is the master
/// track, so an ordinary track — and a bus — routes at that *track* strip
/// and runs through its device chain.
fn live_topology_commands() -> Value {
    json!([
        {
            "kind": "create-track-strip",
            "trackId": "master",
            "name": "Master",
            "state": { "gain": 0.8, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": false
        },
        {
            "kind": "create-track-strip",
            "trackId": "lead",
            "name": "Lead",
            "state": { "gain": 0.8, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [
                { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                  "parameterValues": {},
                  "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" },
                { "id": "d-knead", "name": "Knead", "type": "knead", "bypassed": false,
                  "parameterValues": {} }
            ],
            "honorMuted": true,
            "contributesAudio": false
        },
        {
            "kind": "create-track-strip",
            "trackId": "gated",
            "name": "Pads",
            "state": { "gain": 0.7, "pan": 10, "muted": false, "soloGated": true, "vcaMultiplier": 1 },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": false
        },
        {
            "kind": "create-bus-strip",
            "busId": "verb",
            "name": "Reverb",
            "state": { "gain": 0.9, "pan": -10, "muted": false, "soloGated": true, "vcaMultiplier": 1 },
            "devices": [
                { "id": "d-bus-plugin", "name": "Valhalla", "type": "plugin", "bypassed": false,
                  "parameterValues": {},
                  "externalPluginId": "com.valhalla.room", "externalInstanceId": "inst-2" },
                { "id": "d-bus-knead", "name": "Knead", "type": "knead", "bypassed": false,
                  "parameterValues": {} }
            ],
            "honorMuted": true,
            "contributesAudio": false
        },
        { "kind": "set-track-output", "trackId": "master", "target": { "kind": "master" } },
        { "kind": "set-track-output", "trackId": "lead", "target": { "kind": "track", "trackId": "master" } },
        { "kind": "set-track-output", "trackId": "gated", "target": { "kind": "track", "trackId": "master" } },
        { "kind": "set-track-output", "trackId": "verb", "target": { "kind": "track", "trackId": "master" } },
        { "kind": "add-send", "trackId": "lead", "busId": "verb", "tap": "post-fader", "level": 0.4 },
        { "kind": "set-transport", "playing": true, "positionSeconds": 0 }
    ])
}

/// The acceptance the live producer needs and could not get from its own
/// output shape: the batch a play gesture sends must map, and the batch the
/// *next* play sends must map against the registry the first one left.
///
/// Two shapes are guarded structurally here, and each was reachable from an
/// ordinary session: a hosted plugin anywhere in a chain, and simply
/// pressing play twice. A bus that is itself solo-gated is ordinary too —
/// the producer now sends that gate, and the mapper must take it. The
/// fixture below reflects what the producer emits.
#[test]
fn a_live_topology_batch_maps_and_maps_again_over_itself() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();

    let first = map_unbound_batch(
        &replacing_batch(live_topology_commands()),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("the first play's topology should map");
    assert_eq!(
        first
            .reports
            .iter()
            .map(|report| report.id.as_str())
            .collect::<Vec<_>>(),
        vec!["master", "lead", "gated", "verb"],
        "every strip the batch created owes a report"
    );
    // The hosted plugins degraded; the built-ins are the realized devices.
    assert_eq!(first.reports[1].device_ids, vec!["d-knead".to_string()]);
    assert_eq!(first.reports[3].device_ids, vec!["d-bus-knead".to_string()]);

    let second = map_unbound_batch(
        &replacing_batch(live_topology_commands()),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("a second play must not collide with the first play's strips");
    assert!(
        second
            .ops
            .iter()
            .any(|op| matches!(op, GraphCommand::RemoveTrack(_))),
        "a replacing batch tears the previous topology down"
    );
    assert_eq!(registry.track_count(), 3);
    assert_eq!(registry.bus_count(), 1);
}

/// The same producer batch once the engine holds both plugins: it must map,
/// map again over itself, and this time realise the plugins in their chains
/// beside the built-ins — on a track and on a bus, because the two splice
/// through different engine commands.
#[test]
fn a_live_topology_batch_with_attached_plugins_binds_them_and_maps_again_over_itself() {
    let samples = sample_pool();
    let lookup = HashMap::from([
        (
            "inst-1".to_string(),
            EngineOwnedDevice {
                engine_plugin_id: 1_007,
                chain_kind: DeviceKind::Effect,
            },
        ),
        (
            "inst-2".to_string(),
            EngineOwnedDevice {
                engine_plugin_id: 1_008,
                chain_kind: DeviceKind::Effect,
            },
        ),
    ]);
    let mut registry = GraphRegistry::default();

    let first = map_bound_batch(
        &replacing_batch(live_topology_commands()),
        &mut registry,
        &samples,
        48_000.0,
        &lookup,
    )
    .expect("the first play's topology should map");
    assert_eq!(
        first.reports[1].device_ids,
        vec!["d-plugin".to_string(), "d-knead".to_string()]
    );
    assert_eq!(
        first.reports[3].device_ids,
        vec!["d-bus-plugin".to_string(), "d-bus-knead".to_string()]
    );
    assert!(first.ops.iter().any(
        |op| matches!(op, GraphCommand::InsertTrackDevice { entry, .. }
            if entry.effect_id == 1_007)
    ));
    assert!(first.ops.iter().any(
        |op| matches!(op, GraphCommand::InsertBusDevice { entry, .. }
            if entry.effect_id == 1_008)
    ));

    let second = map_bound_batch(
        &replacing_batch(live_topology_commands()),
        &mut registry,
        &samples,
        48_000.0,
        &lookup,
    )
    .expect("a second play must not collide with the first play's strips");
    // The teardown released both instances rather than retiring them, so
    // the second play binds the very same ids again.
    assert!(second.ops.iter().any(|op| matches!(
        op,
        GraphCommand::RemoveTrackDevice {
            effect_id: 1_007,
            ..
        }
    )));
    assert_eq!(
        second.reports[1].device_ids,
        vec!["d-plugin".to_string(), "d-knead".to_string()]
    );
    assert_eq!(registry.track_count(), 3);
    assert_eq!(registry.bus_count(), 1);
}

/// Assert one teardown arm: the strip holding a retired device is removed
/// only after that retirement.
///
/// Per strip, not across the whole teardown: a strip carrying no device is
/// removed before another strip's devices are retired, and reading the first
/// index of each kind would call that an ordering violation.
fn assert_device_retired_before_its_strip(
    teardown: &[GraphCommand],
    retired_device_strip: impl Fn(&GraphCommand) -> Option<usize>,
    removes_strip: impl Fn(&GraphCommand, usize) -> bool,
    arm: &str,
) {
    let (retire_index, holder) = teardown
        .iter()
        .enumerate()
        .find_map(|(index, op)| retired_device_strip(op).map(|strip| (index, strip)))
        .unwrap_or_else(|| panic!("the {arm}'s built device must be retired"));
    let remove_index = teardown
        .iter()
        .position(|op| removes_strip(op, holder))
        .unwrap_or_else(|| panic!("the {arm} strip that held it must be removed"));
    assert!(
        retire_index < remove_index,
        "a {arm} device is retired while its strip still holds it, not after"
    );
}

/// A replaced topology must not strand what it built: an effect whose strip
/// is removed without it stays registered in the scheduler's shared table,
/// detached, for the rest of the process.
#[test]
fn replacing_a_topology_retires_each_chain_device_before_its_strip() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &replacing_batch(live_topology_commands()),
        &mut registry,
        &samples,
        48_000.0,
    )
    .expect("the first play's topology should map");

    let teardown = registry.take_topology_down();

    // Both arms, because they are separate code: a bus device mistyped onto
    // the track command would leak an effect-table slot per bus device per
    // play with the track assertion still green.
    assert_device_retired_before_its_strip(
        &teardown,
        |op| match op {
            GraphCommand::RemoveTrackDeviceRetired { track_id, .. } => Some(*track_id),
            _ => None,
        },
        |op, strip| matches!(op, GraphCommand::RemoveTrack(id) if *id == strip),
        "track",
    );
    assert_device_retired_before_its_strip(
        &teardown,
        |op| match op {
            GraphCommand::RemoveBusDeviceRetired { bus_id, .. } => Some(*bus_id),
            _ => None,
        },
        |op, strip| matches!(op, GraphCommand::RemoveBus(id) if *id == strip),
        "bus",
    );
    assert_eq!(registry.track_count(), 0);
    assert_eq!(registry.bus_count(), 0);
    assert_eq!(registry.device_count(), 0);
}

/// The engine bootstrap must not run under the engine mutex: it waits on a
/// device stream, and the quit cascade claims that same mutex on the JS
/// thread, where waiting stops the force-exit timer from ever firing.
#[test]
fn a_slot_is_filled_without_holding_its_lock_across_the_construction() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let slot: Mutex<Option<&'static str>> = Mutex::new(None);
    let free_during_construction = AtomicBool::new(false);

    let filled = start_into_empty_slot(&slot, || -> Result<&'static str, String> {
        // From another thread, because a same-thread `try_lock` against a
        // lock this thread holds has no defined answer. A held lock fails
        // this claim, which is the whole assertion.
        std::thread::scope(|scope| {
            scope.spawn(|| {
                free_during_construction.store(slot.try_lock().is_ok(), Ordering::SeqCst);
            });
        });
        Ok("engine")
    });

    assert!(filled.is_ok(), "an empty slot should fill");
    assert!(
        free_during_construction.load(Ordering::SeqCst),
        "the slot's lock must be free while its value is being constructed"
    );
    assert_eq!(
        *slot.lock().expect("the slot is not poisoned"),
        Some("engine")
    );
}

/// Single boot is a property of the install, not of a caller's own
/// serialization: a full slot never constructs a second value.
#[test]
fn a_full_slot_is_never_constructed_into() {
    let slot: Mutex<Option<&'static str>> = Mutex::new(Some("already running"));

    let filled = start_into_empty_slot(&slot, || -> Result<&'static str, String> {
        panic!("a full slot must not construct a second value")
    });

    assert!(filled.is_ok());
    assert_eq!(
        *slot.lock().expect("the slot is not poisoned"),
        Some("already running")
    );
}
