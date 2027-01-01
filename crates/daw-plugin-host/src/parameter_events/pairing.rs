//! Gesture pairing and loss handling for one instance's drained parameter-event
//! batch.

use super::event::{PluginParameterEvent, PluginParameterEventKind};

use std::collections::HashSet;

/// One instance's drained batch, after gesture pairing.
#[derive(Debug, Default, PartialEq)]
pub struct PairedParameterEvents {
    pub events: Vec<PluginParameterEvent>,
    /// Events the queue had no room for. Non-zero means the stream is lossy.
    pub dropped: u32,
}

/// Fold one drained batch against the gestures this instance already has open.
///
/// Four things a consumer must never be handed, because each one leaves a
/// recorder in a state the plugin never asked for:
///
/// * a second begin for a parameter already open — it would nest a gesture that
///   has no nesting, and the first end would close only the inner one;
/// * an end for a parameter that was never opened — it would release a touch
///   nobody took, which in latch mode is what ends a pass;
/// * a non-finite value event — JSON IPC cannot carry `NaN` or `±Inf`, and the
///   renderer rejects an entire batch that contains one, discarding valid edits
///   and `gesture_end` boundaries alongside it;
/// * an open gesture left standing after a lossy drain. A dropped event can be
///   an end, and a touch the host never releases holds its lane in write mode
///   for the rest of the instance's life. So any drop closes every gesture still
///   open: closing early costs the tail of one ride, and not closing costs the
///   lane.
///
/// `open` is per instance and lives with the drain that owns it, so a gesture a
/// plugin never ended dies when the instance is forgotten rather than leaking
/// onto whatever loads next.
pub fn pair_gestures(
    open: &mut HashSet<u32>,
    drained: Vec<PluginParameterEvent>,
    dropped: u32,
) -> PairedParameterEvents {
    let mut events = Vec::with_capacity(drained.len());

    for event in drained {
        match event.kind {
            PluginParameterEventKind::GestureBegin => {
                if !open.insert(event.param_id) {
                    continue;
                }
            }
            PluginParameterEventKind::GestureEnd => {
                if !open.remove(&event.param_id) {
                    continue;
                }
            }
            PluginParameterEventKind::Value => {
                if !event.value.is_finite() {
                    continue;
                }
            }
        }
        events.push(event);
    }

    if dropped > 0 {
        let mut abandoned = open.drain().collect::<Vec<_>>();
        // The set has no order of its own, and an event stream that varies run
        // to run is one no test can pin.
        abandoned.sort_unstable();
        events.extend(
            abandoned
                .into_iter()
                .map(PluginParameterEvent::gesture_cancel),
        );
    }

    PairedParameterEvents { events, dropped }
}

/// Whether a drained batch carries anything worth publishing.
pub fn is_empty_batch(batch: &PairedParameterEvents) -> bool {
    batch.events.is_empty() && batch.dropped == 0
}
