//! The refusals of the graph-command surface.
//!
//! The napi edge sends every command error as text, so these enums exist to make
//! the Rust side of that contract compile-checked: each failure kind is a variant,
//! `Display` carries the exact text the caller receives, and callers convert with
//! `to_string()` at the existing edge. Some of that text is matched by TypeScript;
//! rewording any message needs the matching TypeScript change. All of these are
//! built on control threads, never the audio callback.

use std::fmt;

use daw_engine::timeline::{AUTOMATION_QUEUE_CAPACITY, DEVICE_PARAM_QUEUE_CAPACITY};

mod display;
mod graph_refusal;

pub(crate) use self::graph_refusal::GraphRefusal;

/// A queue-ledger refusal: the batch is refused whole instead of letting the
/// engine drop a write silently.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum QueueCapacityRefusal {
    Automation,
    DeviceParam,
}

impl fmt::Display for QueueCapacityRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Automation => write!(
                f,
                "automation-queue-capacity — this parameter's native queue is full: \
                 {AUTOMATION_QUEUE_CAPACITY} unlanded writes are pending, counting this \
                 batch and every earlier accepted one; the engine would drop further \
                 writes silently, so the batch refuses whole. These slots release when \
                 the engine's progress echo proves earlier writes landed (playback \
                 passing their stamps frees them for the next batch), when a replace or \
                 hold cancels the stale writes, or when a locate behind their stamps \
                 drops them"
            ),
            Self::DeviceParam => write!(
                f,
                "device-param-queue-capacity — this device's pending window is full: \
                 {DEVICE_PARAM_QUEUE_CAPACITY} changes are charged, counting this batch \
                 and every earlier accepted one; the engine would drop the writes \
                 silently, so the batch refuses whole instead. The window frees as the \
                 engine's progress echo proves earlier changes landed — playback passing \
                 their stamps releases them for the next batch"
            ),
        }
    }
}

impl std::error::Error for QueueCapacityRefusal {}

/// The engine slot is filled but its render callback is not running.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum EngineNotRendering {
    /// A graph batch met a stalled stream; `fault` is the stream's last reported
    /// fault kind, already formatted (empty when it reported none).
    StreamStalled {
        fault: String,
    },
    TimelineRetirement,
}

impl fmt::Display for EngineNotRendering {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::StreamStalled { fault } => write!(
                f,
                "engine-not-rendering: the output stream stopped calling back{fault}; the \
                 engine renders nothing until the stream resumes or it is restarted"
            ),
            Self::TimelineRetirement => {
                f.write_str("engine-not-rendering: timeline retirement requires engine recovery")
            }
        }
    }
}

impl std::error::Error for EngineNotRendering {}

/// A fault in an offline mapping call that crosses the wire as an error rather
/// than a batch refusal; the TypeScript backend matches the text prefix.
#[derive(Debug)]
pub(crate) enum MappingFault {
    /// A `prior` that was already accepted once no longer replays.
    PriorNoLongerMaps { reason: Box<GraphRefusal> },
    /// The named session is absent or held at a different revision.
    SessionUnknown { session_id: String, revision: u64 },
}

impl fmt::Display for MappingFault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PriorNoLongerMaps { reason } => {
                write!(f, "previously applied commands no longer map: {reason}")
            }
            Self::SessionUnknown {
                session_id,
                revision,
            } => write!(
                f,
                "mapping session unknown: '{session_id}' is not held at revision {revision} — \
                 resend the full prior to re-establish it"
            ),
        }
    }
}

impl std::error::Error for MappingFault {}

/// A value off the wire that no engine quantity can be built from. `what` names
/// the field as the refusal prints it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ValueRefusal {
    NotFinite { what: String },
    Negative { what: String },
    ExceedsFrameRange { what: String },
    ExceedsRampSpan { what: String },
}

impl fmt::Display for ValueRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFinite { what } => write!(f, "{what} is not a finite number"),
            Self::Negative { what } => write!(f, "{what} is negative"),
            Self::ExceedsFrameRange { what } => write!(f, "{what} exceeds the frame range"),
            Self::ExceedsRampSpan { what } => write!(f, "{what} does not fit a ramp span"),
        }
    }
}

impl std::error::Error for ValueRefusal {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_render_bound_refusals_keep_their_text() {
        assert_eq!(
            GraphRefusal::OfflineSampleRateOutOfRange {
                sample_rate: 7_999.0
            }
            .to_string(),
            "Sample rate 7999 Hz is outside the offline render's supported range of 8000 to \
             384000 Hz"
        );
        assert_eq!(
            GraphRefusal::OfflineFrameCountZero.to_string(),
            "Frame count must be at least 1"
        );
        assert_eq!(
            GraphRefusal::OfflineFrameCountTooLarge { frames: 28_800_001 }.to_string(),
            "Frame count 28800001 exceeds the offline render ceiling of 28800000"
        );
        assert_eq!(
            GraphRefusal::OfflineHeadPastCeiling {
                frames: 28_800_000,
                head_frames: 512,
            }
            .to_string(),
            "offline-render-head-past-ceiling: frame count 28800000 plus the 512-frame \
             compensation head exceeds the offline render ceiling of 28800000"
        );
    }

    #[test]
    fn queue_capacity_refusals_start_with_the_tokens_typescript_matches() {
        assert!(QueueCapacityRefusal::Automation
            .to_string()
            .starts_with("automation-queue-capacity — this parameter's native queue is full: "));
        assert!(QueueCapacityRefusal::DeviceParam
            .to_string()
            .starts_with("device-param-queue-capacity — this device's pending window is full: "));
    }

    #[test]
    fn engine_not_rendering_refusals_carry_the_prefix_typescript_matches() {
        let stalled = EngineNotRendering::StreamStalled {
            fault: " after reporting DeviceChanged".into(),
        }
        .to_string();
        assert_eq!(
            stalled,
            "engine-not-rendering: the output stream stopped calling back after reporting \
             DeviceChanged; the engine renders nothing until the stream resumes or it is restarted"
        );
        assert_eq!(
            EngineNotRendering::TimelineRetirement.to_string(),
            "engine-not-rendering: timeline retirement requires engine recovery"
        );
    }

    #[test]
    fn mapping_faults_carry_the_prefixes_typescript_matches() {
        assert_eq!(
            MappingFault::PriorNoLongerMaps {
                reason: Box::new(GraphRefusal::Commands(vec![(
                    0,
                    GraphRefusal::UnknownStrip {
                        command: "set-track-output",
                        strip_id: "t1".into(),
                    },
                )])),
            }
            .to_string(),
            "previously applied commands no longer map: commands[0]: set-track-output: unknown \
             strip 't1'"
        );
        assert_eq!(
            MappingFault::SessionUnknown {
                session_id: "s1".into(),
                revision: 3
            }
            .to_string(),
            "mapping session unknown: 's1' is not held at revision 3 — resend the full prior \
             to re-establish it"
        );
    }

    /// A batch's refusals join by `; `, behind the command and device prefixes
    /// and the lock's poison text.
    #[test]
    fn composite_refusals_print_the_text_the_formatted_strings_did() {
        let refusal = GraphRefusal::Commands(vec![
            (
                0,
                GraphRefusal::with_command(
                    "set-device-mod-assignments",
                    GraphRefusal::for_device(
                        "d1",
                        GraphRefusal::ModSourceUnknown { source_id: 20 },
                    ),
                ),
            ),
            (
                2,
                GraphRefusal::with_command("write-parameter", QueueCapacityRefusal::Automation),
            ),
        ]);
        let text = refusal.to_string();
        assert!(
            text.starts_with(
                "commands[0]: set-device-mod-assignments: device 'd1' sourceId 20 names no engine \
                 modulation source, past the ceiling of 16; commands[2]: write-parameter: \
                 automation-queue-capacity — "
            ),
            "got: {text}"
        );
        assert_eq!(
            GraphRefusal::lock_poisoned("engine", &"poisoned lock: another task failed inside")
                .to_string(),
            "Failed to lock engine: poisoned lock: another task failed inside"
        );
        assert_eq!(
            GraphRefusal::Value(ValueRefusal::NotFinite {
                what: "gain".into()
            })
            .to_string(),
            "gain is not a finite number"
        );
    }
}
