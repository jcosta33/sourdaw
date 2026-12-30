//! Latency event and compensation decision tests.

use super::super::service::publish_compensation;
use super::super::signals::{
    latency_change_payload, latency_compensation, notify_latency_change, LatencyCompensation,
    PluginLatencyChanged,
};
use super::super::Engine;
use crate::host::native_bridge::{LatencyChange, PluginControlError};
use daw_plugin_host::PluginError;
use std::sync::{Arc, Mutex};

fn changed(
    latency_ms: f64,
    latency_frames: usize,
) -> Result<Option<LatencyChange>, PluginControlError<PluginError>> {
    Ok(Some(LatencyChange {
        latency_ms,
        latency_frames,
    }))
}

fn unchanged() -> Result<Option<LatencyChange>, PluginControlError<PluginError>> {
    Ok(None)
}

fn timed_out() -> Result<Option<LatencyChange>, PluginControlError<PluginError>> {
    Err(PluginControlError::Refused(
        crate::host::native_bridge::PluginControlRefusal::TimedOut {
            plugin: "fixture".to_string(),
        },
    ))
}

#[test]
fn a_changed_latency_becomes_an_event_payload_carrying_milliseconds() {
    let payload = latency_change_payload("inst-1", &changed(10.0, 441));

    assert_eq!(
        payload,
        Some(PluginLatencyChanged {
            instance_id: "inst-1".to_string(),
            latency_ms: 10.0,
        })
    );
}

#[test]
fn an_unchanged_poll_emits_nothing() {
    assert_eq!(latency_change_payload("inst-1", &unchanged()), None);
}

#[test]
fn a_failed_requery_emits_nothing_rather_than_a_fabricated_latency() {
    assert_eq!(
        latency_change_payload("inst-1", &timed_out()),
        None,
        "a failed re-query must not publish a latency the plugin never reported"
    );
}

#[test]
fn a_changed_latency_compensates_the_instances_effect_with_the_new_frame_count() {
    assert_eq!(
        latency_compensation(Some(7), &changed(10.0, 441)),
        Some(LatencyCompensation {
            effect_id: 7,
            latency_frames: 441,
        })
    );
}

#[test]
fn an_unchanged_poll_compensates_nothing() {
    assert_eq!(latency_compensation(Some(7), &unchanged()), None);
}

#[test]
fn a_failed_requery_compensates_nothing_rather_than_a_fabricated_latency() {
    assert_eq!(
        latency_compensation(Some(7), &timed_out()),
        None,
        "a failed re-query must not aim a delay line at a latency the plugin never reported"
    );
}

#[test]
fn one_polled_change_both_emits_the_event_and_compensates_the_effect() {
    let refreshed = changed(14.5, 640);

    assert_eq!(
        latency_change_payload("inst-9", &refreshed),
        Some(PluginLatencyChanged {
            instance_id: "inst-9".to_string(),
            latency_ms: 14.5,
        })
    );
    assert_eq!(
        latency_compensation(Some(3), &refreshed),
        Some(LatencyCompensation {
            effect_id: 3,
            latency_frames: 640,
        })
    );
}

#[test]
fn a_change_on_an_instance_the_graph_does_not_hold_emits_the_event_and_compensates_nothing() {
    let refreshed = changed(14.5, 640);

    assert!(
        latency_change_payload("inst-9", &refreshed).is_some(),
        "the panel still shows the plugin's own reported latency"
    );
    assert_eq!(
        latency_compensation(None, &refreshed),
        None,
        "an instance the graph does not hold has no effect id to address"
    );
}

#[test]
fn the_payload_serialises_with_the_snake_case_wire_names_the_frontend_reads() {
    let json = serde_json::to_string(&PluginLatencyChanged {
        instance_id: "inst-7".to_string(),
        latency_ms: 2.5,
    })
    .expect("payload serialises");

    assert_eq!(json, r#"{"instance_id":"inst-7","latency_ms":2.5}"#);
}

/// The two figures a compensation carries are both `usize`, so nothing but
/// a test that reads the command back proves the effect is addressed by the
/// id and aimed at the frame count rather than the other way round.
#[test]
fn publishing_a_compensation_aims_the_named_effect_at_the_declared_frame_count() {
    let (handle, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    let engine: Engine = Arc::new(Mutex::new(Some(handle)));

    publish_compensation(
        &engine,
        "inst-1",
        LatencyCompensation {
            effect_id: 7,
            latency_frames: 441,
        },
    );

    let mut published = Vec::new();
    while let Ok(command) = command_rx.pop() {
        if let daw_engine::scheduler::GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames,
            dry_delay,
        } = command
        {
            published.push((effect_id, latency_frames, dry_delay.is_some()));
        }
    }

    assert_eq!(
        published,
        vec![(7, 441, true)],
        "the command names the instance's effect, the latency the plugin reported, and \
         the dry line a bypassed pass runs at it"
    );
}

#[test]
fn notifying_before_the_watcher_starts_is_a_no_op() {
    // The sender is only installed by `start`, which no unit test runs; this
    // asserts a plugin loaded in a headless build cannot panic on its wake.
    notify_latency_change("never-started");
}
