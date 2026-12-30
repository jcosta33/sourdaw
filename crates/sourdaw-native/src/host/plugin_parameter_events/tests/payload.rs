//! Payload tests: conversion, wire shape and lossy batches.

use super::support::*;
use super::*;

fn paired(events: Vec<PluginParameterEvent>, dropped: u32) -> PairedParameterEvents {
    PairedParameterEvents { events, dropped }
}

#[test]
fn a_value_edit_becomes_a_payload_carrying_the_parameter_and_its_setting() {
    assert_eq!(
        parameter_events_payload(
            "inst-1",
            paired(vec![PluginParameterEvent::value(3, 0.25)], 0)
        ),
        Some(PluginParameterEvents {
            generation: None,
            instance_id: "inst-1".to_string(),
            events: vec![PluginParameterEventDto {
                editor: None,
                cancelled: None,
                param_id: 3,
                kind: PluginParameterEventKindDto::Value,
                value: Some(0.25),
            }],
        })
    );
}

/// Every tick that finds the signal raised visits every instance, and all
/// but one of them have nothing. An empty event would be a re-render the
/// renderer was given no reason for.
#[test]
fn an_instance_with_nothing_drained_emits_nothing() {
    assert_eq!(
        parameter_events_payload("inst-1", paired(Vec::new(), 0)),
        None
    );
}

/// The boundaries have to reach the renderer with the values between them,
/// or a recorder cannot tell one held ride from a run of separate nudges.
#[test]
fn a_bracketed_ride_reaches_the_renderer_whole_and_in_order() {
    let payload = parameter_events_payload(
        "inst-1",
        paired(
            vec![
                PluginParameterEvent::gesture_begin(4),
                PluginParameterEvent::value(4, 0.6),
                PluginParameterEvent::gesture_end(4),
            ],
            0,
        ),
    )
    .expect("a bracketed ride is worth publishing");

    assert_eq!(
        payload.events,
        vec![
            PluginParameterEventDto {
                editor: None,
                cancelled: None,
                param_id: 4,
                kind: PluginParameterEventKindDto::GestureBegin,
                value: None,
            },
            PluginParameterEventDto {
                editor: None,
                cancelled: None,
                param_id: 4,
                kind: PluginParameterEventKindDto::Value,
                value: Some(0.6),
            },
            PluginParameterEventDto {
                editor: None,
                cancelled: None,
                param_id: 4,
                kind: PluginParameterEventKindDto::GestureEnd,
                value: None,
            },
        ]
    );
}

/// A gesture boundary is not a setting. Publishing `0.0` on one would have a
/// recorder write a point at zero the moment the user took hold.
#[test]
fn a_gesture_boundary_carries_no_value_on_the_wire() {
    let json = serde_json::to_string(&PluginParameterEvents {
        generation: None,
        instance_id: "inst-7".to_string(),
        events: vec![PluginParameterEventDto {
            editor: None,
            cancelled: None,
            param_id: 2,
            kind: PluginParameterEventKindDto::GestureBegin,
            value: None,
        }],
    })
    .expect("payload serialises");

    assert_eq!(
        json,
        r#"{"instance_id":"inst-7","events":[{"param_id":2,"kind":"gesture_begin"}]}"#
    );
}

#[test]
fn the_payload_serialises_with_the_snake_case_wire_names_the_frontend_reads() {
    let json = serde_json::to_string(&PluginParameterEvents {
        generation: None,
        instance_id: "inst-7".to_string(),
        events: vec![PluginParameterEventDto {
            editor: None,
            cancelled: None,
            param_id: 2,
            kind: PluginParameterEventKindDto::Value,
            value: Some(0.5),
        }],
    })
    .expect("payload serialises");

    assert_eq!(
        json,
        r#"{"instance_id":"inst-7","events":[{"param_id":2,"kind":"value","value":0.5}]}"#
    );
}

/// A drop still publishes what survived. The alternative — withholding the
/// batch — turns a gap in a ride into a control frozen at its old value.
#[test]
fn a_lossy_batch_still_publishes_the_events_it_kept() {
    let payload = parameter_events_payload(
        "inst-1",
        paired(vec![PluginParameterEvent::value(1, 0.5)], 4),
    );

    assert!(payload.is_some());
}
