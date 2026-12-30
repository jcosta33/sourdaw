//! Parameter-event wire types and their conversion from plugin events.

use daw_plugin_host::{
    is_empty_batch, PairedParameterEvents, PluginParameterEvent, PluginParameterEventKind,
};
use serde::Serialize;

/// Wire event name. The TS listener mirrors this string verbatim — never rename.
pub const PLUGIN_PARAMETER_EVENTS_EVENT: &str = "plugin-parameter-events";

/// One plugin-originated parameter event, as the renderer reads it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginParameterEventKindDto {
    /// The user took hold of this parameter inside the plugin's editor.
    GestureBegin,
    /// The plugin set this parameter to `value`.
    Value,
    /// The user let go.
    GestureEnd,
}

/// Payload element of `plugin-parameter-events`. snake_case on the wire, like
/// every other plugin DTO.
///
/// `value` is present only on a `value` event: a gesture boundary reports that
/// the user took hold or let go and carries no setting, and inventing one here
/// would be a reading the plugin never made.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginParameterEventDto {
    pub param_id: u32,
    pub kind: PluginParameterEventKindDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
}

/// Payload of `plugin-parameter-events`: one instance's edits, in the order the
/// plugin produced them.
///
/// Batched rather than one event per edit because a continuous ride emits a
/// value per block, and a per-edit IPC message would put thousands of round
/// trips a second on the renderer for one knob.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginParameterEvents {
    pub instance_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub events: Vec<PluginParameterEventDto>,
}

fn to_dto(event: PluginParameterEvent) -> PluginParameterEventDto {
    match event.kind {
        PluginParameterEventKind::GestureBegin => PluginParameterEventDto {
            param_id: event.param_id,
            editor: event.editor.then_some(true),
            cancelled: event.cancelled.then_some(true),
            kind: PluginParameterEventKindDto::GestureBegin,
            value: None,
        },
        PluginParameterEventKind::Value => PluginParameterEventDto {
            param_id: event.param_id,
            editor: event.editor.then_some(true),
            cancelled: event.cancelled.then_some(true),
            kind: PluginParameterEventKindDto::Value,
            value: Some(event.value),
        },
        PluginParameterEventKind::GestureEnd => PluginParameterEventDto {
            param_id: event.param_id,
            editor: event.editor.then_some(true),
            cancelled: event.cancelled.then_some(true),
            kind: PluginParameterEventKindDto::GestureEnd,
            value: None,
        },
    }
}

/// Decide what one instance's drained batch should emit.
///
/// Split out from the thread body so the emit rule is testable without a live
/// plugin or an event sink. A batch with nothing in it emits nothing: a tick
/// that found the signal raised for one instance still visits the others, and an
/// empty event would have the renderer re-render for no change.
pub fn parameter_events_payload(
    instance_id: &str,
    batch: PairedParameterEvents,
) -> Option<PluginParameterEvents> {
    if is_empty_batch(&batch) {
        return None;
    }

    Some(PluginParameterEvents {
        instance_id: instance_id.to_string(),
        generation: None,
        events: batch.events.into_iter().map(to_dto).collect(),
    })
}
