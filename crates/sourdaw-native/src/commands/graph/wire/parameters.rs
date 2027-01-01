use daw_engine::timeline::MAX_TRACK_DEVICES;
use serde::Deserialize;

/// The most parameters one `set-device-parameters` record may carry.
///
/// Sized from the wire producer, not any claimed instrument vocabulary: a
/// full patch emits one key per patch field plus one per `macros` slot, and
/// 128 holds one full patch with headroom; the TypeScript mirror of this
/// ceiling is what pins that fit. Whether the
/// instrument honours a key is its own affair; a well-shaped name it does
/// not recognize is simply a silent no-op there. The ceiling is charged
/// against the record's length before any key is resolved, so a hostile
/// record is refused without ever parsing a single name.
pub(in crate::commands) const MAX_IMMEDIATE_DEVICE_PARAMETERS: usize = 128;

/// The most immediate device parameters one whole batch may carry, summed
/// across every immediate parameter record, including a grouped Grinder update.
///
/// This ceiling bounds the sum of every record's key count in one batch.
/// The honest maximum is one full patch written to every device slot of
/// one strip in one animation frame, since the producer batches one frame
/// of gestures at a time.
/// `map_batch` charges each record's key count against a running total
/// before that record's keys are parsed, refusing the batch whole — naming
/// the running count and this ceiling — the moment it would be crossed.
pub(in crate::commands) const MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH: usize =
    MAX_TRACK_DEVICES * MAX_IMMEDIATE_DEVICE_PARAMETERS;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RouteTargetPayload {
    Master,
    #[serde(rename_all = "camelCase")]
    Bus {
        bus_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Track {
        track_id: String,
    },
}

#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum SendTapPayload {
    PreFader,
    PostFader,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum StripParameterTargetPayload {
    #[serde(rename_all = "camelCase")]
    TrackFader { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackPan { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackMuteGate { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackSoloGate { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackDirectOutputGate { track_id: String },
    #[serde(rename_all = "camelCase")]
    TrackSendLevel { track_id: String, bus_id: String },
    #[serde(rename_all = "camelCase")]
    TrackSendSoloGate { track_id: String, bus_id: String },
    #[serde(rename_all = "camelCase")]
    VcaFader { vca_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum DeviceParameterTargetPayload {
    #[serde(rename_all = "camelCase")]
    DeviceParameter {
        track_id: String,
        device_id: String,
        parameter_id: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "shape", rename_all = "kebab-case")]
pub enum ParameterWritePayload {
    #[serde(rename_all = "camelCase")]
    RampTo {
        value: f64,
        start_time: f64,
        land_time: f64,
    },
    #[serde(rename_all = "camelCase")]
    Smoothed {
        value: f64,
        time: f64,
        time_constant_seconds: f64,
    },
    #[serde(rename_all = "camelCase")]
    Step { value: f64, time: f64 },
    #[serde(rename_all = "camelCase")]
    Hold { time: f64 },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "shape", rename_all = "kebab-case")]
pub enum DeviceParameterWritePayload {
    #[serde(rename_all = "camelCase")]
    Step { value: f64, time: f64 },
    #[serde(rename_all = "camelCase")]
    Hold { time: f64 },
}
