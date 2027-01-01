//! Wire payloads for the native transport and the telemetry that rides its
//! position reply.
//!
//! The frontend mirrors these types by hand, so every serde attribute here is
//! a contract.

use std::collections::BTreeMap;

use daw_engine::scheduler::{FermenterReading, ScoringReading};
use daw_engine::timeline::ClapAuxReturnReadiness;
use daw_engine::{CaptureClockQuality, CaptureClockSnapshot};
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};

use crate::commands::graph::GrinderModelReceipt;

/// One tempo segment of the arrangement's map, in seconds on the engine clock.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempoSegmentPayload {
    pub start_seconds: f64,
    pub beats_per_minute: f64,
}

/// One time-signature segment of the arrangement's map.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeSignatureSegmentPayload {
    pub start_seconds: f64,
    pub numerator: u16,
    pub denominator: u16,
}

/// The transport's loop region. Absent means "no loop", which is not the same
/// as a disabled one: both stop the engine wrapping, but only the second
/// remembers where the musician left the locators.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopRegionPayload {
    pub enabled: bool,
    pub start_seconds: f64,
    pub end_seconds: f64,
    #[serde(default)]
    pub authored_bounds: Option<AuthoredLoopBoundsPayload>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoredLoopBoundsPayload {
    pub start_beat: f64,
    pub end_beat: f64,
}

/// Everything the engine's transport follows, as one replacing write.
///
/// The two maps travel together because the engine holds them as one object:
/// a block that read a new tempo map against the old meter map would report a
/// bar position that never existed.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransportMapsPayload {
    pub tempo: Vec<TempoSegmentPayload>,
    pub time_signature: Vec<TimeSignatureSegmentPayload>,
    #[serde(default)]
    pub loop_region: Option<LoopRegionPayload>,
}

/// What the engine did with the maps.
///
/// `sampleRate` is echoed because it is the rate the frames were derived
/// against; a caller that wants to reason about the engine's grid needs the
/// number this command actually used, not the one it assumed.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransportMapsApplied {
    pub sample_rate: f64,
    pub tempo_segments: u32,
    pub time_signature_segments: u32,
    pub loop_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authored_loop_frames_match: Option<bool>,
    /// The fence number [`EngineTransportPosition::batches_applied`] reaches
    /// once this install has drained, so a caller can tell a later reading
    /// from one taken before the maps reached the audio thread. Numbered from
    /// the same counter `apply_graph_commands` numbers its own batches from:
    /// the engine counts one stream of fences, so two producers numbering it
    /// separately would be two numbers for one count.
    pub admitted_batch: u64,
}

/// A held peak as it crosses the JSON bridge.
///
/// JSON cannot carry an infinite number, and `serde_json` turns one into
/// `null`, which the renderer would read as silence. An output that blew up
/// is a measurement the meter must show, so an infinite peak travels as the
/// exact string `"Infinity"` and every other peak stays a plain number. The
/// renderer's `peakLevel` reader is the other half of this rule. Peaks come
/// from `f32::max` folds, so they are never NaN.
struct WirePeak(f64);

impl Serialize for WirePeak {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.0 == f64::INFINITY {
            serializer.serialize_str("Infinity")
        } else {
            serializer.serialize_f64(self.0)
        }
    }
}

fn serialize_peak<S: Serializer>(peak: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    WirePeak(*peak).serialize(serializer)
}

fn serialize_peak_map<S: Serializer>(
    peaks: &BTreeMap<String, f64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let mut map = serializer.serialize_map(Some(peaks.len()))?;
    for (strip_id, peak) in peaks {
        map.serialize_entry(strip_id, &WirePeak(*peak))?;
    }
    map.end()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ClapAuxReturnReadinessPayload {
    Ready,
    NeedsLatencyAlignment,
    ActivationInvalidated,
}

impl From<ClapAuxReturnReadiness> for ClapAuxReturnReadinessPayload {
    fn from(readiness: ClapAuxReturnReadiness) -> Self {
        match readiness {
            ClapAuxReturnReadiness::Ready => Self::Ready,
            ClapAuxReturnReadiness::NeedsLatencyAlignment => Self::NeedsLatencyAlignment,
            ClapAuxReturnReadiness::ActivationInvalidated => Self::ActivationInvalidated,
        }
    }
}

/// Where the engine's transport stands, as one wire payload.
///
/// `running` distinguishes a stopped engine from an engine parked at frame
/// zero: every number reads zero in both cases and only this flag says which.
/// It is also false for an engine that exists but whose output stream has
/// produced no render callback within the engine's stall window — a handle
/// existing is not the same as the device rendering it, and a caller that
/// only checked "does an engine exist" would call a stalled stream running.
/// `loopWraps` counts how many times the playhead crossed the loop end since
/// the engine started; a consumer that sees it change knows the position went
/// backwards on purpose rather than jumping.
///
/// `batchesApplied` is the only field that says *when* this reading was taken
/// with respect to a command. A position cannot: a locate that resolved on
/// this side was fenced onto the command ring, not drained, so the next
/// reading may still report where the transport was before it. The count is
/// the witness — a reading carrying a count at or above the fence number a
/// command was admitted at was taken after that command reached the audio
/// thread. It travels on the transport snapshot itself
/// ([`TransportPositionSnapshot::batches_applied`](daw_engine::scheduler::TransportPositionSnapshot::batches_applied)), which is what makes it a
/// statement about *this* playhead rather than about some other callback's.
///
/// `masterPeak` makes no such claim and is paired with nothing here. It rides
/// this reply because the renderer already polls this command once per
/// animation frame, and a second command at the same cadence would double the
/// bridge wakeups to deliver a number the same frame is going to paint —
/// economy, not a statement that the level and the position belong to one
/// callback. Anything that needed them to would have to ask for a channel that
/// publishes them together, and nothing does.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineTransportPosition {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub grinder_models: Vec<GrinderModelReceipt>,
    pub running: bool,
    pub playing: bool,
    pub position_seconds: f64,
    pub playhead_frame: f64,
    pub loop_wraps: f64,
    pub batches_applied: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_monitor_ready: Option<bool>,
    #[serde(default)]
    pub clap_aux_return_readiness: BTreeMap<String, ClapAuxReturnReadinessPayload>,
    /// String: witnessed handle; null: modern no-handle; absent: unavailable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine_incarnation: Option<Option<String>>,
    pub tempo: f64,
    pub time_sig_num: u16,
    pub time_sig_denom: u16,
    /// The engine's held master peak, linear and non-negative, or the string
    /// `"Infinity"` when the output blew up (see [`WirePeak`]). Zero for an
    /// engine that is not running, which is also what a running engine
    /// handing the device silence reports — `running` is what tells them
    /// apart, exactly as it does for every other number here. When `running`
    /// is false because the render callback has stalled, this and the other
    /// position fields on the payload are the last values that callback
    /// published, not what anyone is currently hearing.
    #[serde(serialize_with = "serialize_peak")]
    pub master_peak: f64,
    /// Every timeline track strip's own held peak, keyed by the strip id the
    /// renderer knows it by — one entry per track strip the registry holds,
    /// held at the engine like the master. A strip the registry has not
    /// registered is absent from the map, never zero: zero would claim a
    /// reading the engine never published for it, while an absent key says
    /// plainly that none exists yet. Each value follows the `masterPeak` wire
    /// rule: linear, non-negative, and `"Infinity"` for a strip that blew up.
    #[serde(serialize_with = "serialize_peak_map")]
    pub strip_peaks: BTreeMap<String, f64>,
    /// What every native Tuner body last detected, keyed by the device id the
    /// renderer knows it by — one entry per scoring device the registry
    /// holds, on whatever strip and whether or not that strip is the one the
    /// musician is hearing. That is the same law `stripPeaks` states above:
    /// the map is keyed for everything the engine holds a reading for, and the
    /// renderer decides which of them it may trust from its own carried set. A
    /// map that pre-filtered by carrier would make an absent key mean either
    /// "no such device" or "not yours", and the renderer could not tell which.
    ///
    /// It rides this reply for the same reason `masterPeak` does: the renderer
    /// already polls this command once per animation frame, which is exactly
    /// the rate a needle is painted at, and a tuner body has no port of its
    /// own to push a reading over the way the Web Audio twin's worklet does.
    pub tuner_telemetry: BTreeMap<String, TunerTelemetryPayload>,
    /// What every native Fermenter body last rendered, keyed by the device id
    /// the renderer knows it by — one entry per Fermenter device the registry
    /// holds, on whatever strip and whether or not that strip is the one the
    /// musician is hearing. That is the same law `tunerTelemetry` states above:
    /// the registry holds all readings, and the renderer filters them by its
    /// own audible carried set. An absent entry means "no such device", never
    /// "not yours to read".
    ///
    /// It rides this reply for the same reason `masterPeak` does: the renderer
    /// already polls this command once per animation frame, which is exactly
    /// the rate a meter is painted at, and a Fermenter body has no port of its
    /// own to push a reading over the way the Web Audio twin's worklet does.
    #[serde(default)]
    pub fermenter_telemetry: BTreeMap<String, FermenterTelemetryPayload>,
    pub capture_clock: Option<EngineCaptureClock>,
    pub capture_clock_query: Option<EngineCaptureClockQuery>,
}

/// Native monotonic seconds, not Unix or renderer time. This date belongs to
/// the position/wrap/batch in this reply, including when delivery is delayed.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCaptureClock {
    pub epoch: u64,
    pub stream_epoch: u64,
    pub sample_rate: f64,
    pub presentation_seconds: f64,
    pub quality: EngineCaptureClockQuality,
    /// Measured local query uncertainty; not a bound on hardware accuracy.
    pub uncertainty_seconds: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EngineCaptureClockQuality {
    Estimated,
    Degraded,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCaptureClockQuery {
    pub epoch: u64,
    pub entered_seconds: f64,
    pub leaving_seconds: f64,
}

impl From<CaptureClockSnapshot> for EngineCaptureClock {
    fn from(clock: CaptureClockSnapshot) -> Self {
        Self {
            epoch: clock.epoch,
            stream_epoch: clock.stream_epoch,
            sample_rate: clock.sample_rate,
            presentation_seconds: clock.presentation_seconds,
            quality: match clock.quality {
                CaptureClockQuality::Estimated => EngineCaptureClockQuality::Estimated,
                CaptureClockQuality::Degraded => EngineCaptureClockQuality::Degraded,
            },
            uncertainty_seconds: clock.uncertainty_seconds,
        }
    }
}

/// One Tuner body's detection, in the wire's units.
///
/// The engine reads and publishes `f32`; the wire is `f64` like every other
/// number on this payload, and the widening is the only thing done to it. A
/// payload that rounded a frequency or rescaled the cents would put a
/// different needle in front of the musician than the one the analyser
/// computed.
///
/// An inactive reading is not an absent one: a tuner hearing nothing publishes
/// `active: false`, and the panel has to show *that* rather than hold the last
/// pitch it saw. So every field travels whatever `active` says, and the
/// renderer's own projection decides what a display does with them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunerTelemetryPayload {
    pub active: bool,
    pub frequency: f64,
    pub cents: f64,
    pub confidence: f64,
    pub note_index: u32,
    pub octave: i32,
    pub midi_note: i32,
}

impl From<ScoringReading> for TunerTelemetryPayload {
    fn from(reading: ScoringReading) -> Self {
        Self {
            active: reading.active,
            frequency: f64::from(reading.frequency),
            cents: f64::from(reading.cents),
            confidence: f64::from(reading.confidence),
            note_index: reading.note_index,
            octave: reading.octave,
            midi_note: reading.midi_note,
        }
    }
}

/// One Fermenter body's meter and voice count, in the wire's units.
///
/// The engine reads and publishes `f32`; the wire is `f64` like every other
/// number on this payload, and the widening is the only thing done to it. The
/// scope is the instrument's fixed 128-sample left-channel window, widened
/// sample for sample.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FermenterTelemetryPayload {
    pub active_voices: u32,
    #[serde(serialize_with = "serialize_peak")]
    pub peak_l: f64,
    #[serde(serialize_with = "serialize_peak")]
    pub peak_r: f64,
    pub scope: Vec<f64>,
}

impl From<FermenterReading> for FermenterTelemetryPayload {
    fn from(reading: FermenterReading) -> Self {
        Self {
            active_voices: reading.active_voices,
            peak_l: f64::from(reading.peak_l),
            peak_r: f64::from(reading.peak_r),
            scope: reading
                .scope
                .iter()
                .map(|sample| f64::from(*sample))
                .collect(),
        }
    }
}
