//! The native transport's maps, its loop region, and where its playhead is.
//!
//! ## Why this is not part of the graph batch
//!
//! `graph.rs` records the transport ownership law: the graph's `set-transport`
//! owns `is_playing` and the song position, and nothing else. Tempo, meter and
//! the loop region are a different producer's truth — the arrangement's tempo
//! map, its time-signature map and the transport store's loop — and they change
//! on their own schedule, not once per play. Smuggling them into the live
//! topology batch would tie a tempo edit to a topology replacement and give one
//! command two owners. So they arrive here, on their own command, and the
//! engine holds them until the next one replaces them.
//!
//! ## Frames are derived here, never sent
//!
//! Every position on the wire is seconds, exactly as `set-transport`'s
//! `positionSeconds` is. The renderer does not know the device sample rate the
//! engine actually opened, so a frame count it computed would be right only by
//! coincidence. The conversion uses the live engine's own rate
//! ([`seconds_to_frames`]), which is the one number that cannot be wrong.
//!
//! ## Reading the playhead back
//!
//! [`engine_transport_position`] is a poll, not a push. The engine publishes
//! its position into a triple buffer once per audio callback; this reads the
//! latest value without waking the renderer, so the renderer decides its own
//! rate — one read per animation frame, never one per audio block. The reading
//! is deliberately taken from the transport channel rather than from
//! `GraphProgressSnapshot`, whose `playhead_frame` is the command-admission
//! ledger's release evidence and means a happens-before, not a cursor position.
//! That channel is the whole of the *position*, batch count included: the two
//! channels are published one after another at the end of every callback, so a
//! reader taking one field from each can pair a count with a playhead the
//! engine never held at the same moment.
//!
//! The master peak, and every strip peak, on the same reply are the fields
//! drawn from elsewhere, and it is allowed to be because they claim nothing
//! about the position beside them — see [`EngineTransportPosition`]. A field
//! that did make such a claim would have to arrive on the transport channel
//! or not at all.

use crate::commands::graph::{finite, seconds_to_frames};
use crate::commands::graph_refusals::ValueRefusal;
use crate::state::AppState;
use daw_engine::scheduler::{GraphCommand, ScoringReading, StripPeak, TransportPositionSnapshot};
use daw_engine::timeline::ClapAuxReturnReadiness;
use daw_engine::transport_map::{
    LoopRegion, TempoMap, TempoSegment, TimeSignatureMap, TimeSignatureSegment, TransportMapError,
    TransportMaps,
};
use daw_engine::{CaptureClockQuality, CaptureClockSnapshot};
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};
use std::collections::{BTreeMap, HashMap};
use std::fmt;

use daw_engine::scheduler::FermenterReading;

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
/// ([`TransportPositionSnapshot::batches_applied`]), which is what makes it a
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
    pub grinder_models: Vec<super::graph::GrinderModelReceipt>,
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

/// The engine's own snapshot, in the wire's units.
///
/// `rendering` is the render-callback liveness verdict
/// ([`daw_engine::EngineHandle::is_rendering`]), taken by the caller while it
/// still holds the engine lock this snapshot was read under. `running` on the
/// returned payload is exactly that verdict: an engine that exists but has
/// stopped rendering is not running, even though every other field here still
/// carries the last position the callback published before it stalled.
fn transport_position_payload(
    snapshot: TransportPositionSnapshot,
    master_peak: f32,
    strip_peaks: BTreeMap<String, f64>,
    tuner_telemetry: BTreeMap<String, TunerTelemetryPayload>,
    fermenter_telemetry: BTreeMap<String, FermenterTelemetryPayload>,
    sample_rate: f64,
    rendering: bool,
) -> EngineTransportPosition {
    EngineTransportPosition {
        engine_id: None,
        grinder_models: Vec::new(),
        running: rendering,
        playing: snapshot.playing,
        position_seconds: snapshot.playhead_frame as f64 / sample_rate,
        playhead_frame: snapshot.playhead_frame as f64,
        loop_wraps: snapshot.loop_wraps as f64,
        batches_applied: snapshot.batches_applied as f64,
        input_monitor_ready: None,
        clap_aux_return_readiness: BTreeMap::new(),
        engine_incarnation: None,
        tempo: snapshot.tempo,
        time_sig_num: snapshot.time_sig_num,
        time_sig_denom: snapshot.time_sig_denom,
        master_peak: f64::from(master_peak),
        strip_peaks,
        tuner_telemetry,
        fermenter_telemetry,
        capture_clock: snapshot.capture_clock.map(EngineCaptureClock::from),
        capture_clock_query: None,
    }
}

/// Every scoring device's reading, widened onto the wire.
///
/// The registry's own map is already keyed by device id and already holds an
/// entry for exactly the devices with a body publishing into it
/// ([`crate::commands::graph::GraphRegistry::scoring_readings`]), so there is
/// nothing to select here — only the widening.
fn tuner_telemetry_payload(
    readings: BTreeMap<String, ScoringReading>,
) -> BTreeMap<String, TunerTelemetryPayload> {
    readings
        .into_iter()
        .map(|(device_id, reading)| (device_id, TunerTelemetryPayload::from(reading)))
        .collect()
}

/// Every Fermenter device's reading, widened onto the wire.
///
/// The registry's own map is already keyed by device id and already holds an
/// entry for exactly the devices with a body publishing into it
/// ([`crate::commands::graph::GraphRegistry::fermenter_readings`]), so there
/// is nothing to select here — only the widening.
fn fermenter_telemetry_payload(
    readings: BTreeMap<String, FermenterReading>,
) -> BTreeMap<String, FermenterTelemetryPayload> {
    readings
        .into_iter()
        .map(|(device_id, reading)| (device_id, FermenterTelemetryPayload::from(reading)))
        .collect()
}

/// Every strip in `strips` the registry's own map names, keyed by the strip
/// id rather than the native id the engine measured it under.
///
/// A strip the map does not name is dropped rather than kept under its native
/// id: a caller reading this payload knows only strip ids, and a numeric
/// fallback would read as a strip id that happens to look like a number
/// instead of as what it is — a track the registry has not (or no longer)
/// registered.
fn strip_peaks_payload(
    strips: &[StripPeak],
    track_strip_ids: &HashMap<usize, &str>,
) -> BTreeMap<String, f64> {
    strips
        .iter()
        .filter_map(|strip| {
            track_strip_ids
                .get(&strip.track_id)
                .map(|strip_id| ((*strip_id).to_string(), f64::from(strip.peak)))
        })
        .collect()
}

/// One segment per start frame: the last of those that convert onto it.
///
/// The renderer integrates its maps in seconds and collapses changes only
/// within a beat tolerance, because it does not know the rate the device
/// opened at; two changes, or a change and a ramp sample, under one frame
/// apart therefore round onto one frame here. The engine's maps refuse a
/// segment that does not start on a strictly later frame than the one before
/// it, and that refusal installs nothing, so the session would keep playing
/// its previous map. The last segment on a frame is the one that governs it —
/// the renderer's own rule for two changes on one beat, "arrive at the first,
/// govern from the last" — and every segment sharing a frame started within
/// one frame of it, so dropping the others moves no change by more than the
/// rounding to frames already does. Only adjacent segments are compared:
/// a frame that goes backwards is a producer fault the engine still refuses.
fn last_per_frame<T>(segments: Vec<T>, start_frame: fn(&T) -> u64) -> Vec<T> {
    let mut kept: Vec<T> = Vec::with_capacity(segments.len());
    for segment in segments {
        match kept.last_mut() {
            Some(previous) if start_frame(previous) == start_frame(&segment) => *previous = segment,
            _ => kept.push(segment),
        }
    }
    kept
}

// Each segment is checked for the engine's own refusals before the collapse,
// because the collapse may drop it: a malformed segment is refused wherever it
// sits, never hidden by a later one on its frame.
fn tempo_segments(
    payload: &[TempoSegmentPayload],
    sample_rate: f32,
) -> Result<Vec<TempoSegment>, TransportMapsRefusal> {
    let segments = payload
        .iter()
        .map(|segment| {
            let beats_per_minute = finite(segment.beats_per_minute, "tempo segment bpm")?;
            if beats_per_minute <= 0.0 {
                return Err(TransportMapsRefusal::UnusableTempo(
                    TransportMapError::NonPositiveTempo,
                ));
            }
            Ok(TempoSegment {
                start_frame: seconds_to_frames(
                    segment.start_seconds,
                    sample_rate,
                    "tempo segment start",
                )?,
                beats_per_minute,
            })
        })
        .collect::<Result<Vec<_>, TransportMapsRefusal>>()?;
    Ok(last_per_frame(segments, |segment| segment.start_frame))
}

fn time_signature_segments(
    payload: &[TimeSignatureSegmentPayload],
    sample_rate: f32,
) -> Result<Vec<TimeSignatureSegment>, TransportMapsRefusal> {
    let segments = payload
        .iter()
        .map(|segment| {
            if segment.numerator == 0 || segment.denominator == 0 {
                return Err(TransportMapsRefusal::UnusableTimeSignature(
                    TransportMapError::NonPositiveTimeSignature,
                ));
            }
            Ok(TimeSignatureSegment {
                start_frame: seconds_to_frames(
                    segment.start_seconds,
                    sample_rate,
                    "time signature segment start",
                )?,
                numerator: segment.numerator,
                denominator: segment.denominator,
            })
        })
        .collect::<Result<Vec<_>, TransportMapsRefusal>>()?;
    Ok(last_per_frame(segments, |segment| segment.start_frame))
}

fn loop_region(
    payload: Option<LoopRegionPayload>,
    sample_rate: f32,
) -> Result<LoopRegion, ValueRefusal> {
    let Some(region) = payload else {
        return Ok(LoopRegion::default());
    };
    Ok(LoopRegion {
        enabled: region.enabled,
        start_frame: seconds_to_frames(region.start_seconds, sample_rate, "loop start")?,
        end_frame: seconds_to_frames(region.end_seconds, sample_rate, "loop end")?,
    })
}

/// Why a maps write could not be turned into engine maps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TransportMapsRefusal {
    Value(ValueRefusal),
    UnusableTempo(TransportMapError),
    UnusableTimeSignature(TransportMapError),
}

impl fmt::Display for TransportMapsRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Value(refusal) => refusal.fmt(f),
            Self::UnusableTempo(error) => write!(f, "tempo map is unusable: {error}"),
            Self::UnusableTimeSignature(error) => {
                write!(f, "time signature map is unusable: {error}")
            }
        }
    }
}

impl std::error::Error for TransportMapsRefusal {}

impl From<ValueRefusal> for TransportMapsRefusal {
    fn from(refusal: ValueRefusal) -> Self {
        Self::Value(refusal)
    }
}

/// Build the engine-side objects a maps write installs.
///
/// Split out of the command so the mapping — the part that can silently swap a
/// numerator for a denominator, or derive a frame against the wrong rate — is
/// testable without a live device.
pub(crate) fn transport_maps_commands(
    payload: &TransportMapsPayload,
    sample_rate: f32,
) -> Result<(Vec<GraphCommand>, TransportMapsApplied), TransportMapsRefusal> {
    let rate = f64::from(sample_rate);
    let tempo = TempoMap::new(&tempo_segments(&payload.tempo, sample_rate)?, rate)
        .map_err(TransportMapsRefusal::UnusableTempo)?;
    let time_signature = TimeSignatureMap::new(&time_signature_segments(
        &payload.time_signature,
        sample_rate,
    )?)
    .map_err(TransportMapsRefusal::UnusableTimeSignature)?;
    let region = loop_region(payload.loop_region, sample_rate)?;

    let applied = TransportMapsApplied {
        sample_rate: rate,
        tempo_segments: tempo.segment_count() as u32,
        time_signature_segments: time_signature.segment_count() as u32,
        loop_enabled: region.active_end().is_some(),
        // Stamped by whoever publishes the fence: a mapping that is never sent
        // has no fence number, and inventing one here would name a batch the
        // engine will never drain.
        admitted_batch: 0,
    };

    Ok((
        vec![
            GraphCommand::SetTransportMaps(Box::new(TransportMaps {
                tempo,
                time_signature,
                sample_rate: rate,
            })),
            GraphCommand::SetLoopRegion(region),
        ],
        applied,
    ))
}

/// Install the arrangement's tempo map, meter map and loop region.
///
/// Refuses when no engine is running rather than answering a cheerful nothing:
/// this command has no lazy bootstrap of its own (the graph batch owns that),
/// so a caller that reached it with no engine has an ordering fault, and a
/// silent success would hide it until the first wrong bar line.
///
/// Declared `async` for the same reason `engine_rt_diagnostics` is: it takes
/// the engine mutex, and doing that on the shell's event-loop thread would
/// block it behind a live audio session. The guard is a `std::sync::Mutex` and
/// nothing awaits under it.
pub async fn set_transport_maps(
    payload: TransportMapsPayload,
    state: &AppState,
) -> Result<TransportMapsApplied, String> {
    // Registry before engine, the order `apply_graph_commands` takes them in:
    // both locks are held here because the fence this publishes has to be
    // numbered by the same counter that numbers a graph batch's.
    let mut registry_guard = state
        .graph
        .lock()
        .map_err(|error| format!("Failed to lock graph registry: {error}"))?;

    let mut engine_guard = state
        .engine
        .lock()
        .map_err(|error| format!("Failed to lock engine: {error}"))?;

    let Some(engine) = engine_guard.as_mut() else {
        return Err("no native engine is running".to_string());
    };

    let (ops, mut applied) = transport_maps_commands(&payload, engine.sample_rate())
        .map_err(|refusal| refusal.to_string())?;
    engine
        .send_graph_batch(ops)
        .map_err(|error| format!("transport maps were not applied: {error:?}"))?;

    // Numbered only once the fence is published, and from the graph registry's
    // own counter: the engine numbers every fence it drains, whichever command
    // sent it, so a counter that skipped this one would leave every later graph
    // batch numbered below the count it is compared against.
    applied.admitted_batch = registry_guard.record_fenced_batch();
    Ok(applied)
}

/// Largest stereo frame block one `engine_master_pcm_chunk` poll returns.
const MAX_MASTER_PCM_FRAMES: u32 = 8_192;

/// Read non-shadowed master PCM from the engine's lock-free analysis rings into
/// planar little-endian bytes: an 8-byte header (`u32` frame count, `f32` sample
/// rate) followed by `frame_count` left samples then `frame_count` right samples.
///
/// With `reset = true`, drains both master PCM rings under the engine lock and
/// returns an empty byte vector without popping into output buffers, so a
/// restarting or discontinuous display reader never replays backlog PCM.
///
/// A stopped engine answers with an empty byte vector; the renderer treats that
/// (and a zero frame count) as "no PCM this frame", not as an error. Polling at
/// UI rate keeps the callback's side purely lock-free pushes into `rtrb`.
pub async fn engine_master_pcm_chunk(
    max_frames: u32,
    reset: bool,
    state: &AppState,
) -> Result<Vec<u8>, String> {
    if reset {
        let mut engine_guard = state
            .engine
            .lock()
            .map_err(|error| format!("Failed to lock engine: {error}"))?;
        if let Some(engine) = engine_guard.as_mut() {
            engine.clear_master_pcm();
        }
        return Ok(Vec::new());
    }

    let cap = usize::try_from(max_frames.clamp(1, MAX_MASTER_PCM_FRAMES))
        .map_err(|error| format!("Invalid master PCM max_frames: {error}"))?;
    let mut left = vec![0.0f32; cap];
    let mut right = vec![0.0f32; cap];

    let (frames, sample_rate) = {
        let mut engine_guard = state
            .engine
            .lock()
            .map_err(|error| format!("Failed to lock engine: {error}"))?;
        let Some(engine) = engine_guard.as_mut() else {
            return Ok(Vec::new());
        };
        let sample_rate = engine.sample_rate();
        let frames = engine.read_master_pcm(&mut left, &mut right);
        (frames, sample_rate)
    };

    encode_master_pcm_chunk(&left[..frames], &right[..frames], sample_rate)
}

fn encode_master_pcm_chunk(
    left: &[f32],
    right: &[f32],
    sample_rate: f32,
) -> Result<Vec<u8>, String> {
    let frame_count = u32::try_from(left.len())
        .map_err(|error| format!("Invalid master PCM frame count: {error}"))?;
    let mut bytes = Vec::with_capacity(8 + left.len() * 8);
    bytes.extend_from_slice(&frame_count.to_le_bytes());
    bytes.extend_from_slice(&sample_rate.to_le_bytes());
    for sample in left {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    for sample in right {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(bytes)
}

#[cfg(test)]
mod master_pcm_tests {
    use super::*;

    #[test]
    fn encodes_planar_little_endian_frames_after_an_eight_byte_header() {
        let left = [0.25f32, -0.5, 0.125];
        let right = [-0.75f32, 1.5, -1.0];
        let bytes = encode_master_pcm_chunk(&left, &right, 44_100.0).unwrap();

        assert_eq!(bytes.len(), 8 + 6 * 4);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 3);
        assert_eq!(
            f32::from_le_bytes(bytes[4..8].try_into().unwrap()),
            44_100.0
        );
        for (index, expected) in left.iter().enumerate() {
            let start = 8 + index * 4;
            let actual = f32::from_le_bytes(bytes[start..start + 4].try_into().unwrap());
            assert_eq!(&actual, expected);
        }
        for (index, expected) in right.iter().enumerate() {
            let start = 8 + left.len() * 4 + index * 4;
            let actual = f32::from_le_bytes(bytes[start..start + 4].try_into().unwrap());
            assert_eq!(&actual, expected);
        }
    }

    #[test]
    fn zero_frame_chunk_still_carries_the_header_and_rate() {
        let bytes = encode_master_pcm_chunk(&[], &[], 48_000.0).unwrap();

        assert_eq!(bytes.len(), 8);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 0);
        assert_eq!(
            f32::from_le_bytes(bytes[4..8].try_into().unwrap()),
            48_000.0
        );
    }

    #[test]
    fn reset_and_read_commands_without_engine_return_empty_payloads() {
        let state = AppState::default();
        let reset_bytes = crate::block_on_test(engine_master_pcm_chunk(1, true, &state)).unwrap();
        let read_bytes = crate::block_on_test(engine_master_pcm_chunk(1, false, &state)).unwrap();
        assert!(reset_bytes.is_empty());
        assert!(read_bytes.is_empty());
    }
}

/// Read where the engine's transport stands.
///
/// Returns the not-running shape rather than an error when no engine exists,
/// for the same reason the diagnostics poll does: asking a stopped engine where
/// it is is a legitimate question with a true answer.
pub async fn engine_transport_position(
    state: &AppState,
) -> Result<EngineTransportPosition, String> {
    // Registry before engine, the order `set_transport_maps` takes them in:
    // the strip-peak map below is keyed by native ids the registry hands out
    // and read against a meter snapshot taken from the engine, so both locks
    // are held here to keep the two agreeing on which strip a native id names
    // at the moment this snapshot is taken.
    let registry_guard = state
        .graph
        .lock()
        .map_err(|error| format!("Failed to lock graph registry: {error}"))?;

    let mut engine_guard = state
        .engine
        .lock()
        .map_err(|error| format!("Failed to lock engine: {error}"))?;

    let Some(engine) = engine_guard.as_mut() else {
        return Ok(EngineTransportPosition {
            engine_incarnation: Some(None),
            ..EngineTransportPosition::default()
        });
    };

    let (epoch, entered_seconds) = engine.capture_clock_now();

    let sample_rate = f64::from(engine.sample_rate());
    let rendering = engine.is_rendering();
    // One read, deliberately. The batch count that dates this reading rides on
    // the transport snapshot itself, so the pairing is the engine's own single
    // publish rather than an ordering this side could only hope for.
    let snapshot = engine.transport_position_snapshot();
    // A second read, deliberately, and read once: the master peak and every
    // strip peak below both come from this one snapshot, because the level is
    // its own channel at the engine and makes none of the pairing claims the
    // position's fields make — see [`EngineTransportPosition`].
    let meter = engine.meter_snapshot();
    let strip_peaks = strip_peaks_payload(meter.strips(), &registry_guard.track_strip_ids());
    // Read under the registry lock this call already holds. The readings
    // themselves are atomics the audio thread publishes into, so taking them
    // here costs the callback nothing and needs no channel of its own.
    let tuner_telemetry = tuner_telemetry_payload(registry_guard.scoring_readings());
    let fermenter_telemetry = fermenter_telemetry_payload(registry_guard.fermenter_readings());

    let mut payload = transport_position_payload(
        snapshot,
        meter.master_peak,
        strip_peaks,
        tuner_telemetry,
        fermenter_telemetry,
        sample_rate,
        rendering,
    );
    payload.clap_aux_return_readiness = snapshot
        .clap_aux_return_readiness
        .into_iter()
        .flatten()
        .filter_map(|(bus_id, readiness)| {
            let id = registry_guard.bus_id_for_native_id(bus_id)?;
            Some((
                id.to_owned(),
                ClapAuxReturnReadinessPayload::from(readiness),
            ))
        })
        .collect();
    payload.capture_clock_query = Some(EngineCaptureClockQuery {
        epoch,
        entered_seconds,
        leaving_seconds: engine.capture_clock_now().1,
    });
    payload.engine_id = Some(engine.instance_id().to_string());
    payload.input_monitor_ready = engine.timeline_input_monitor_ready().then_some(true);
    payload.grinder_models = registry_guard.native_grinder_readback(engine.instance_id());
    payload.engine_incarnation = registry_guard.engine_incarnation().map(Some);
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn maps_payload() -> TransportMapsPayload {
        TransportMapsPayload {
            tempo: vec![
                TempoSegmentPayload {
                    start_seconds: 0.0,
                    beats_per_minute: 120.0,
                },
                TempoSegmentPayload {
                    start_seconds: 2.0,
                    beats_per_minute: 90.0,
                },
            ],
            time_signature: vec![TimeSignatureSegmentPayload {
                start_seconds: 0.0,
                numerator: 7,
                denominator: 8,
            }],
            loop_region: Some(LoopRegionPayload {
                enabled: true,
                start_seconds: 1.0,
                end_seconds: 3.0,
            }),
        }
    }

    /// The renderer sends seconds; the engine grid is frames. A conversion done
    /// against anything but the engine's own rate lands the map on the wrong
    /// samples, and every number on this payload is a `f64` so the mistake would
    /// serialize and render without complaint.
    #[test]
    fn seconds_become_frames_against_the_engines_own_sample_rate() {
        let (ops, applied) =
            transport_maps_commands(&maps_payload(), 44_100.0).expect("maps should build");

        assert_eq!(applied.sample_rate, 44_100.0);
        assert_eq!(applied.tempo_segments, 2);
        assert_eq!(applied.time_signature_segments, 1);
        assert!(applied.loop_enabled);

        let Some(GraphCommand::SetLoopRegion(region)) = ops.get(1) else {
            panic!("the second command should be the loop region");
        };
        assert_eq!(region.start_frame, 44_100);
        assert_eq!(region.end_frame, 132_300);

        let Some(GraphCommand::SetTransportMaps(maps)) = ops.first() else {
            panic!("the first command should be the maps");
        };
        // The second tempo segment starts at 2s, so the frame just before it
        // still reads the first tempo and the frame at it reads the second.
        assert_eq!(maps.tempo.tempo_at(88_199), 120.0);
        assert_eq!(maps.tempo.tempo_at(88_200), 90.0);
        assert_eq!(maps.time_signature.at(0), (7, 8));
    }

    /// A loop shorter than the engine's floor is held but not honoured, so the
    /// applied report must say so rather than echoing the caller's `enabled`.
    #[test]
    fn a_loop_too_short_to_honour_is_reported_as_not_looping() {
        let payload = TransportMapsPayload {
            loop_region: Some(LoopRegionPayload {
                enabled: true,
                start_seconds: 1.0,
                end_seconds: 1.000_01,
            }),
            ..maps_payload()
        };

        let (_, applied) = transport_maps_commands(&payload, 48_000.0).expect("maps should build");

        assert!(!applied.loop_enabled);
    }

    #[test]
    fn a_map_the_engine_refuses_names_which_map_it_was() {
        let payload = TransportMapsPayload {
            tempo: vec![TempoSegmentPayload {
                start_seconds: 1.0,
                beats_per_minute: 120.0,
            }],
            ..maps_payload()
        };

        let Err(error) = transport_maps_commands(&payload, 48_000.0) else {
            panic!("a map that does not start at zero is unusable");
        };

        assert_eq!(
            error,
            TransportMapsRefusal::UnusableTempo(TransportMapError::DoesNotStartAtZero)
        );
        assert_eq!(
            error.to_string(),
            "tempo map is unusable: a transport map's first segment must start at frame 0"
        );
    }

    /// Segments past the frame range must be refused by the conversion itself,
    /// naming the field. Pre-fix this payload was refused too — but only by
    /// accident of structure: both later starts saturated to `u64::MAX`, and
    /// `TempoMap::new` rejected the collapsed map for breaking its
    /// strictly-increasing-frames rule, an error that names no range breach.
    /// The assertion below pins the conversion's own refusal.
    #[test]
    fn a_map_with_segments_past_the_frame_range_is_refused() {
        let payload = TransportMapsPayload {
            tempo: vec![
                TempoSegmentPayload {
                    start_seconds: 0.0,
                    beats_per_minute: 120.0,
                },
                TempoSegmentPayload {
                    start_seconds: 1e30,
                    beats_per_minute: 90.0,
                },
                TempoSegmentPayload {
                    start_seconds: 2e30,
                    beats_per_minute: 60.0,
                },
            ],
            ..maps_payload()
        };

        let Err(error) = transport_maps_commands(&payload, 48_000.0) else {
            panic!("segments past the frame range must refuse the whole map");
        };

        assert_eq!(
            error.to_string(),
            "tempo segment start exceeds the frame range"
        );
    }

    const ONE_FRAME_AT_48K: f64 = 1.0 / 48_000.0;

    fn tempo_at_seconds(start_seconds: f64, beats_per_minute: f64) -> TempoSegmentPayload {
        TempoSegmentPayload {
            start_seconds,
            beats_per_minute,
        }
    }

    fn meter_at_seconds(
        start_seconds: f64,
        numerator: u16,
        denominator: u16,
    ) -> TimeSignatureSegmentPayload {
        TimeSignatureSegmentPayload {
            start_seconds,
            numerator,
            denominator,
        }
    }

    /// The maps a payload installs, or why the conversion refused them.
    fn installed_maps(
        payload: &TransportMapsPayload,
        sample_rate: f32,
    ) -> Result<Box<TransportMaps>, String> {
        let (mut ops, _) =
            transport_maps_commands(payload, sample_rate).map_err(|refusal| refusal.to_string())?;
        match ops.remove(0) {
            GraphCommand::SetTransportMaps(maps) => Ok(maps),
            _ => panic!("the first command should be the maps"),
        }
    }

    /// Two tempo changes 0.4 of a frame apart round onto one frame. The engine
    /// refuses two segments on one frame, so without the collapse the whole map
    /// is refused and the session keeps its previous one (#5214).
    #[test]
    fn tempo_segments_under_one_frame_apart_install_as_the_later_one() {
        let payload = TransportMapsPayload {
            tempo: vec![
                tempo_at_seconds(0.0, 120.0),
                tempo_at_seconds(1.0, 100.0),
                tempo_at_seconds(1.0 + 0.4 * ONE_FRAME_AT_48K, 90.0),
            ],
            ..maps_payload()
        };

        let maps = installed_maps(&payload, 48_000.0)
            .expect("two tempo changes under one frame apart should install");

        assert_eq!(maps.tempo.segment_count(), 2);
        assert_eq!(maps.tempo.tempo_at(47_999), 120.0);
        assert_eq!(maps.tempo.tempo_at(48_000), 90.0);
    }

    #[test]
    fn meter_segments_under_one_frame_apart_install_as_the_later_one() {
        let payload = TransportMapsPayload {
            time_signature: vec![
                meter_at_seconds(0.0, 4, 4),
                meter_at_seconds(1.0, 3, 4),
                meter_at_seconds(1.0 + 0.4 * ONE_FRAME_AT_48K, 7, 8),
            ],
            ..maps_payload()
        };

        let maps = installed_maps(&payload, 48_000.0)
            .expect("two meter changes under one frame apart should install");

        assert_eq!(maps.time_signature.segment_count(), 2);
        assert_eq!(maps.time_signature.at(47_999), (4, 4));
        assert_eq!(maps.time_signature.at(48_000), (7, 8));
    }

    /// The collapse drops a segment, so it must not drop the refusal a
    /// malformed one earns: a producer fault stays a refusal wherever it sits.
    #[test]
    fn a_malformed_tempo_sharing_a_frame_is_still_refused() {
        for bad_tempo in [0.0, -5.0] {
            let tempo = TransportMapsPayload {
                tempo: vec![
                    tempo_at_seconds(0.0, 120.0),
                    tempo_at_seconds(1.0, bad_tempo),
                    tempo_at_seconds(1.0 + 0.4 * ONE_FRAME_AT_48K, 90.0),
                ],
                ..maps_payload()
            };

            let error = installed_maps(&tempo, 48_000.0)
                .expect_err(&format!("a tempo of {bad_tempo} is refused"));

            assert_eq!(
                error,
                format!(
                    "tempo map is unusable: {}",
                    TransportMapError::NonPositiveTempo
                ),
                "tempo {bad_tempo}"
            );
        }
    }

    #[test]
    fn a_malformed_meter_sharing_a_frame_is_still_refused() {
        for (numerator, denominator) in [(0, 4), (3, 0)] {
            let meter = TransportMapsPayload {
                time_signature: vec![
                    meter_at_seconds(0.0, 4, 4),
                    meter_at_seconds(1.0, numerator, denominator),
                    meter_at_seconds(1.0 + 0.4 * ONE_FRAME_AT_48K, 7, 8),
                ],
                ..maps_payload()
            };

            let error = installed_maps(&meter, 48_000.0)
                .expect_err(&format!("a {numerator}/{denominator} meter is refused"));

            assert_eq!(
                error,
                format!(
                    "time signature map is unusable: {}",
                    TransportMapError::NonPositiveTimeSignature
                ),
                "meter {numerator}/{denominator}"
            );
        }
    }

    /// Only segments on one frame collapse. A segment on an earlier frame than
    /// the one before it is a producer fault, and the engine still refuses it.
    #[test]
    fn a_segment_behind_the_one_before_it_is_still_refused() {
        let payload = TransportMapsPayload {
            tempo: vec![
                tempo_at_seconds(0.0, 120.0),
                tempo_at_seconds(2.0, 100.0),
                tempo_at_seconds(1.0, 90.0),
            ],
            ..maps_payload()
        };

        let error = installed_maps(&payload, 48_000.0).expect_err("a backwards map is refused");

        assert_eq!(
            error,
            format!("tempo map is unusable: {}", TransportMapError::OutOfOrder)
        );
    }

    /// A frame repeated after a later one is a backwards map, not a shared
    /// frame: only adjacent segments collapse, so neither map may fold the
    /// repeat into the earlier segment on that frame and install.
    #[test]
    fn a_tempo_frame_repeated_after_a_later_one_is_still_refused() {
        let tempo = TransportMapsPayload {
            tempo: vec![
                tempo_at_seconds(0.0, 120.0),
                tempo_at_seconds(1.0, 100.0),
                tempo_at_seconds(2.0, 90.0),
                tempo_at_seconds(1.0, 80.0),
            ],
            ..maps_payload()
        };
        for sample_rate in [44_100.0, 48_000.0, 96_000.0] {
            let error = installed_maps(&tempo, sample_rate).expect_err("a repeat is refused");
            assert_eq!(
                error,
                format!("tempo map is unusable: {}", TransportMapError::OutOfOrder),
                "sample rate {sample_rate}"
            );
        }
    }

    #[test]
    fn a_meter_frame_repeated_after_a_later_one_is_still_refused() {
        let meter = TransportMapsPayload {
            time_signature: vec![
                meter_at_seconds(0.0, 4, 4),
                meter_at_seconds(1.0, 3, 4),
                meter_at_seconds(2.0, 7, 8),
                meter_at_seconds(1.0, 5, 4),
            ],
            ..maps_payload()
        };

        for sample_rate in [44_100.0, 48_000.0, 96_000.0] {
            let error = installed_maps(&meter, sample_rate).expect_err("a repeat is refused");
            assert_eq!(
                error,
                format!(
                    "time signature map is unusable: {}",
                    TransportMapError::OutOfOrder
                ),
                "sample rate {sample_rate}"
            );
        }
    }

    /// The issue's repro as the renderer projects it: tempo 120 at beat 4 and
    /// 90 at beat 4.00002, 0.48 of a 48 kHz frame apart. The payload is the one
    /// `projectEngineTransportMaps.spec.ts` pins the projection to, read from
    /// the same file, so the two sides cannot drift apart.
    #[test]
    fn the_sub_frame_tempo_step_repro_installs_the_later_tempo() {
        let payload: TransportMapsPayload = serde_json::from_str(include_str!(
            "../../tests/fixtures/sub_frame_tempo_step_maps.json"
        ))
        .expect("the fixture is the wire payload");

        let maps = installed_maps(&payload, 48_000.0).expect("the repro should install");

        assert_eq!(maps.tempo.segment_count(), 2);
        assert_eq!(maps.tempo.tempo_at(95_999), 120.0);
        assert_eq!(maps.tempo.tempo_at(96_000), 90.0);
    }

    /// splitmix64: seeded and dependency-free, so every case reproduces from
    /// its seed.
    struct SplitMix64(u64);

    impl SplitMix64 {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut mixed = self.0;
            mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            mixed ^ (mixed >> 31)
        }

        /// Uniform in `[0, 1)`.
        fn unit(&mut self) -> f64 {
            (self.next() >> 11) as f64 / (1u64 << 53) as f64
        }

        fn below(&mut self, bound: u64) -> u64 {
            self.next() % bound
        }
    }

    /// A gap between two segments, in frames: under one, exactly one, or many.
    fn gap_frames(rng: &mut SplitMix64) -> f64 {
        match rng.below(3) {
            0 => 0.01 + 0.98 * rng.unit(),
            1 => 1.0,
            _ => (2 + rng.below(4_000)) as f64 + rng.unit(),
        }
    }

    /// A tempo in the arrangement's own tempo-change range.
    fn tempo_bpm(rng: &mut SplitMix64) -> f64 {
        20.0 + 979.0 * rng.unit()
    }

    /// A projected map: instant changes and ramp runs whose samples step
    /// toward the run's target, every segment a generated gap after the one
    /// before, and a meter change beside every tempo segment.
    fn generated_payload(rng: &mut SplitMix64, sample_rate: f32) -> TransportMapsPayload {
        let frame_seconds = 1.0 / f64::from(sample_rate);
        let mut bpm = tempo_bpm(rng);
        let mut tempo = vec![tempo_at_seconds(0.0, bpm)];
        let mut time_signature = vec![meter_at_seconds(0.0, 4, 4)];
        let mut seconds = 0.0;
        for _ in 0..1 + rng.below(12) {
            let from = bpm;
            let target = tempo_bpm(rng);
            let samples = if rng.below(2) == 0 {
                1
            } else {
                2 + rng.below(16)
            };
            for sample in 1..=samples {
                seconds += gap_frames(rng) * frame_seconds;
                bpm = from + (target - from) * sample as f64 / samples as f64;
                tempo.push(tempo_at_seconds(seconds, bpm));
                time_signature.push(meter_at_seconds(
                    seconds,
                    1 + rng.below(15) as u16,
                    1 << rng.below(5),
                ));
            }
        }
        TransportMapsPayload {
            tempo,
            time_signature,
            loop_region: None,
        }
    }

    /// Every projected map installs, whatever its changes' spacing against the
    /// device's frames; the segment in force at every frame is the last change
    /// at or before it; no change moves by a frame or more; and the collapse
    /// adds no beat error beyond what rounding each boundary to its frame
    /// already makes (#5214).
    #[test]
    fn every_projected_map_installs_with_the_last_change_governing_each_frame() {
        let mut collapsed = 0usize;
        for sample_rate in [44_100.0f32, 48_000.0, 96_000.0] {
            let rate = f64::from(sample_rate);
            let frame_seconds = 1.0 / rate;
            for seed in 0..400u64 {
                let case = format!("seed {seed} at {rate} Hz");
                let mut rng = SplitMix64(seed);
                let payload = generated_payload(&mut rng, sample_rate);
                let frames: Vec<u64> = payload
                    .tempo
                    .iter()
                    .map(|segment| {
                        seconds_to_frames(segment.start_seconds, sample_rate, "oracle")
                            .expect("generated seconds are finite and non-negative")
                    })
                    .collect();

                let maps = installed_maps(&payload, sample_rate)
                    .unwrap_or_else(|error| panic!("{case}: refused: {error}"));

                let tempo = tempo_segments(&payload.tempo, sample_rate).expect("tempo converts");
                let meter = time_signature_segments(&payload.time_signature, sample_rate)
                    .expect("meter converts");
                assert!(
                    tempo
                        .windows(2)
                        .all(|pair| pair[0].start_frame < pair[1].start_frame),
                    "{case}: tempo frames do not strictly increase"
                );
                assert!(
                    meter
                        .windows(2)
                        .all(|pair| pair[0].start_frame < pair[1].start_frame),
                    "{case}: meter frames do not strictly increase"
                );
                collapsed += frames.len() - tempo.len();

                let governing = |frame: u64| {
                    frames
                        .iter()
                        .rposition(|start| *start <= frame)
                        .expect("the map opens at frame zero")
                };
                for &start in &frames {
                    for frame in [start.saturating_sub(1), start, start + 1] {
                        let index = governing(frame);
                        let change = &payload.time_signature[index];
                        assert_eq!(
                            maps.tempo.tempo_at(frame),
                            payload.tempo[index].beats_per_minute,
                            "{case}: tempo at frame {frame}"
                        );
                        assert_eq!(
                            maps.time_signature.at(frame),
                            (change.numerator, change.denominator),
                            "{case}: meter at frame {frame}"
                        );
                    }
                }
                for (index, change) in payload.tempo.iter().enumerate() {
                    let moved_to = payload.tempo[governing(frames[index])].start_seconds;
                    assert!(
                        (moved_to - change.start_seconds).abs() < frame_seconds,
                        "{case}: change {index} gave way to one a frame or more away"
                    );
                }

                // One second past the last change, integrated three ways: by the
                // installed map; over every payload segment on its rounded frame,
                // a collapsed one spanning nothing; and over every payload
                // segment in exact seconds.
                let end_frame = frames.last().expect("the map opens at zero") + rate as u64;
                let installed = maps.tempo.beats_at(end_frame, rate);
                let mut on_frames = 0.0;
                let mut exact = 0.0;
                let mut rounding_bound = 0.0;
                for (index, segment) in payload.tempo.iter().enumerate() {
                    let (next_frame, next_seconds) = payload
                        .tempo
                        .get(index + 1)
                        .map_or((end_frame, end_frame as f64 / rate), |next| {
                            (frames[index + 1], next.start_seconds)
                        });
                    on_frames += (next_frame - frames[index]) as f64 / rate
                        * segment.beats_per_minute
                        / 60.0;
                    exact +=
                        (next_seconds - segment.start_seconds) * segment.beats_per_minute / 60.0;
                    if let Some(previous) = index.checked_sub(1).map(|at| payload.tempo[at]) {
                        rounding_bound += 0.5
                            * frame_seconds
                            * (previous.beats_per_minute - segment.beats_per_minute).abs()
                            / 60.0;
                    }
                }
                assert!(
                    (installed - on_frames).abs() <= 1e-9 * on_frames.max(1.0),
                    "{case}: installed {installed} beats, uncollapsed on frames {on_frames}"
                );
                assert!(
                    (installed - exact).abs() <= rounding_bound + 1e-9 * exact.max(1.0),
                    "{case}: installed {installed} beats, exact {exact}, bound {rounding_bound}"
                );
            }
        }
        assert!(
            collapsed > 0,
            "the generator must produce segments that share a frame"
        );
    }

    /// The frontend mirror type is hand-maintained (crates/sourdaw-native/AGENTS.md),
    /// so the wire shape is a contract: pin every key.
    #[test]
    fn the_position_payload_serializes_with_camel_case_keys() {
        let json = serde_json::to_string(&EngineTransportPosition {
            engine_id: None,
            grinder_models: Vec::new(),
            running: true,
            playing: true,
            position_seconds: 1.5,
            playhead_frame: 72_000.0,
            loop_wraps: 2.0,
            batches_applied: 11.0,
            input_monitor_ready: None,
            clap_aux_return_readiness: BTreeMap::new(),
            engine_incarnation: None,
            capture_clock: Some(EngineCaptureClock {
                epoch: 7,
                stream_epoch: 2,
                sample_rate: 48_000.0,
                presentation_seconds: 12.25,
                quality: EngineCaptureClockQuality::Estimated,
                uncertainty_seconds: None,
            }),
            capture_clock_query: Some(EngineCaptureClockQuery {
                epoch: 7,
                entered_seconds: 12.3,
                leaving_seconds: 12.35,
            }),
            tempo: 128.0,
            time_sig_num: 5,
            time_sig_denom: 4,
            master_peak: 0.5,
            strip_peaks: [("strip-a".to_string(), 0.25), ("strip-b".to_string(), 0.5)]
                .into_iter()
                .collect(),
            tuner_telemetry: [(
                "d-tuner".to_string(),
                TunerTelemetryPayload {
                    active: true,
                    frequency: 440.5,
                    cents: -2.5,
                    confidence: 0.75,
                    note_index: 9,
                    octave: 4,
                    midi_note: 69,
                },
            )]
            .into_iter()
            .collect(),
            fermenter_telemetry: BTreeMap::new(),
        })
        .expect("position should serialize");

        assert_eq!(
            json,
            concat!(
                r#"{"running":true,"playing":true,"positionSeconds":1.5,"#,
                r#""playheadFrame":72000.0,"loopWraps":2.0,"batchesApplied":11.0,"clapAuxReturnReadiness":{},"#,
                r#""tempo":128.0,"timeSigNum":5,"timeSigDenom":4,"masterPeak":0.5,"#,
                r#""stripPeaks":{"strip-a":0.25,"strip-b":0.5},"#,
                r#""tunerTelemetry":{"d-tuner":{"active":true,"frequency":440.5,"#,
                r#""cents":-2.5,"confidence":0.75,"noteIndex":9,"octave":4,"midiNote":69}},"#,
                r#""fermenterTelemetry":{},"#,
                r#""captureClock":{"epoch":7,"streamEpoch":2,"sampleRate":48000.0,"presentationSeconds":12.25,"quality":"estimated","uncertaintySeconds":null},"#,
                r#""captureClockQuery":{"epoch":7,"enteredSeconds":12.3,"leavingSeconds":12.35}}"#
            )
        );
    }

    #[test]
    fn the_position_payload_serializes_exact_engine_and_model_identity() {
        let json = serde_json::to_value(EngineTransportPosition {
            engine_id: Some("9007199254740993".to_string()),
            grinder_models: vec![crate::commands::graph::GrinderModelReceipt {
                track_id: "track-a".to_string(),
                device_id: "grinder-a".to_string(),
                engine_id: "9007199254740993".to_string(),
                target_generation: "17".to_string(),
                request_id: "19".to_string(),
                content_hash: "a".repeat(64),
            }],
            ..EngineTransportPosition::default()
        })
        .expect("position model identity should serialize");

        assert_eq!(
            json,
            serde_json::json!({
                "engineId": "9007199254740993",
                "grinderModels": [{
                    "trackId": "track-a",
                    "deviceId": "grinder-a",
                    "engineId": "9007199254740993",
                    "targetGeneration": "17",
                    "requestId": "19",
                    "contentHash": "a".repeat(64)
                }],
                "running": false,
                "playing": false,
                "positionSeconds": 0.0,
                "playheadFrame": 0.0,
                "loopWraps": 0.0,
                "batchesApplied": 0.0,
                "clapAuxReturnReadiness": {},
                "tempo": 0.0,
                "timeSigNum": 0,
                "timeSigDenom": 0,
                "masterPeak": 0.0,
                "stripPeaks": {},
                "tunerTelemetry": {},
                "fermenterTelemetry": {},
                "captureClock": null,
                "captureClockQuery": null
            })
        );
    }

    /// A reading the engine published reaches the payload widened and
    /// otherwise untouched, keyed by the device id it was published under, and
    /// an inactive reading travels rather than being dropped.
    ///
    /// The panel needs the inactive one: a tuner that has stopped hearing a
    /// note must read "nothing" on the very frame it stops, and a payload that
    /// carried only active readings would leave the needle parked on the last
    /// pitch heard for as long as the player was silent.
    #[test]
    fn the_payload_carries_every_tuner_reading_the_registry_holds() {
        let readings: BTreeMap<String, ScoringReading> = [
            (
                "d-heard".to_string(),
                ScoringReading {
                    active: true,
                    frequency: 440.5,
                    cents: -2.5,
                    confidence: 0.75,
                    note_index: 9,
                    octave: 4,
                    midi_note: 69,
                },
            ),
            ("d-silent".to_string(), ScoringReading::default()),
        ]
        .into_iter()
        .collect();

        let payload = tuner_telemetry_payload(readings);

        assert_eq!(
            payload.get("d-heard").copied(),
            Some(TunerTelemetryPayload {
                active: true,
                frequency: 440.5,
                cents: -2.5,
                confidence: 0.75,
                note_index: 9,
                octave: 4,
                midi_note: 69,
            }),
            "the reading reached the wire changed"
        );
        assert_eq!(
            payload.get("d-silent").copied(),
            Some(TunerTelemetryPayload::default()),
            "an inactive tuner was dropped from the payload"
        );
    }

    /// A strip is keyed by the strip id the app knows it under, not by the
    /// native id the engine measured it with, and a strip the registry has
    /// not named is dropped rather than surfacing under its numeric id.
    #[test]
    fn strip_peaks_are_keyed_by_the_strip_id_that_owns_the_native_track() {
        let strips = [
            StripPeak {
                track_id: 3,
                peak: 0.25,
            },
            StripPeak {
                track_id: 9,
                peak: 0.5,
            },
            StripPeak {
                track_id: 12,
                peak: 0.75,
            },
        ];
        let track_strip_ids: HashMap<usize, &str> = HashMap::from([(3, "strip-a"), (9, "strip-b")]);

        let payload = strip_peaks_payload(&strips, &track_strip_ids);

        let expected: BTreeMap<String, f64> =
            [("strip-a".to_string(), 0.25), ("strip-b".to_string(), 0.5)]
                .into_iter()
                .collect();
        assert_eq!(payload, expected);
    }

    /// The level the renderer's meter draws comes from the engine's own master
    /// meter channel, widened to the wire's `f64` and otherwise untouched: a
    /// payload that rescaled it, or that reported the transport snapshot's
    /// silence in its place, would put a different number in front of the
    /// musician than the one the device was handed.
    #[test]
    fn the_payload_carries_the_master_peak_the_engine_published() {
        let snapshot = TransportPositionSnapshot {
            clap_aux_return_readiness: [None; 2],
            playing: true,
            playhead_frame: 72_000,
            ..TransportPositionSnapshot::default()
        };

        let position = transport_position_payload(
            snapshot,
            0.25,
            BTreeMap::new(),
            BTreeMap::new(),
            BTreeMap::new(),
            48_000.0,
            true,
        );

        assert_eq!(position.master_peak, 0.25);
    }

    /// JSON has no infinity and `serde_json` writes one as `null`, which the
    /// renderer reads as silence. A blown-up output must reach it as the
    /// `"Infinity"` token, and every finite peak must stay a plain number.
    #[test]
    fn an_infinite_peak_crosses_the_bridge_as_the_infinity_token() {
        let wire = serde_json::to_value(EngineTransportPosition {
            master_peak: f64::INFINITY,
            strip_peaks: [("a".to_string(), f64::INFINITY), ("b".to_string(), 0.5)]
                .into_iter()
                .collect(),
            ..EngineTransportPosition::default()
        })
        .expect("position serializes");

        assert_eq!(wire["masterPeak"], serde_json::json!("Infinity"));
        assert_eq!(wire["stripPeaks"]["a"], serde_json::json!("Infinity"));
        assert_eq!(wire["stripPeaks"]["b"], serde_json::json!(0.5));
    }

    #[test]
    fn a_finite_peak_stays_a_json_number() {
        let wire = serde_json::to_value(EngineTransportPosition {
            master_peak: 0.25,
            strip_peaks: [("a".to_string(), 0.0)].into_iter().collect(),
            ..EngineTransportPosition::default()
        })
        .expect("position serializes");

        assert_eq!(wire["masterPeak"], serde_json::json!(0.25));
        assert_eq!(wire["stripPeaks"]["a"], serde_json::json!(0.0));
    }

    /// Every field of a reading comes from the one snapshot the engine
    /// published, `batchesApplied` included. That field is what a caller uses
    /// to date the reading against a command it sent, so a count drawn from a
    /// second channel would be a count for a different callback than the
    /// playhead beside it.
    #[test]
    fn a_position_is_the_transport_snapshot_the_engine_published() {
        let snapshot = TransportPositionSnapshot {
            clap_aux_return_readiness: [None; 2],
            playing: true,
            playhead_frame: 72_000,
            loop_wraps: 2,
            batches_applied: 11,
            tempo: 128.0,
            time_sig_num: 5,
            time_sig_denom: 4,
            capture_clock: Some(CaptureClockSnapshot {
                epoch: 7,
                stream_epoch: 2,
                sample_rate: 48_000.0,
                presentation_seconds: 12.25,
                quality: CaptureClockQuality::Degraded,
                uncertainty_seconds: Some(0.001),
            }),
        };

        let position = transport_position_payload(
            snapshot,
            0.0,
            BTreeMap::new(),
            BTreeMap::new(),
            BTreeMap::new(),
            48_000.0,
            true,
        );

        assert_eq!(position.batches_applied, 11.0);
        assert_eq!(position.playhead_frame, 72_000.0);
        assert_eq!(position.position_seconds, 1.5);
        assert_eq!(position.loop_wraps, 2.0);
        assert_eq!(
            position.capture_clock,
            snapshot.capture_clock.map(EngineCaptureClock::from)
        );
    }

    /// Mutation this guards: hardcoding `running: true` again. A stalled
    /// engine still has a snapshot — the last one its render callback
    /// published — and the payload must carry those counters through
    /// unchanged while reporting `running: false`, because `running` is the
    /// liveness verdict, not "does a snapshot exist".
    #[test]
    fn a_stalled_engine_answers_running_false_with_its_last_counters() {
        let snapshot = TransportPositionSnapshot {
            clap_aux_return_readiness: [None; 2],
            playing: true,
            playhead_frame: 72_000,
            loop_wraps: 2,
            batches_applied: 11,
            tempo: 128.0,
            time_sig_num: 5,
            time_sig_denom: 4,
            capture_clock: None,
        };

        let position = transport_position_payload(
            snapshot,
            0.5,
            BTreeMap::new(),
            BTreeMap::new(),
            BTreeMap::new(),
            48_000.0,
            false,
        );

        assert!(!position.running);
        assert!(position.playing);
        assert_eq!(position.playhead_frame, 72_000.0);
        assert_eq!(position.batches_applied, 11.0);
    }

    #[test]
    fn a_stopped_engine_reports_the_not_running_shape() {
        let state = AppState::default();

        let position = crate::block_on_test(engine_transport_position(&state))
            .expect("position should be readable");

        assert_eq!(
            position,
            EngineTransportPosition {
                engine_incarnation: Some(None),
                ..EngineTransportPosition::default()
            }
        );
        let wire = serde_json::to_value(&position).expect("position serializes");
        assert!(wire
            .get("engineIncarnation")
            .is_some_and(serde_json::Value::is_null));
        assert!(!position.running);
    }

    #[test]
    fn capture_clock_query_brackets_the_read_in_the_engine_epoch_before_any_callback() {
        let state = AppState::default();
        let (engine, _commands, _retired) =
            daw_engine::engine_handle_for_command_capture(8).unwrap();
        let (epoch, before) = engine.capture_clock_now();
        *state.engine.lock().unwrap() = Some(engine);
        let position = crate::block_on_test(engine_transport_position(&state)).unwrap();
        let query = position.capture_clock_query.unwrap();
        assert_eq!(query.epoch, epoch);
        assert!(query.entered_seconds >= before);
        assert!(query.leaving_seconds >= query.entered_seconds);
        assert!(
            position.capture_clock.is_none(),
            "a query cannot date a sample no callback published"
        );
    }

    /// Without an engine there is nowhere to put the maps. Answering `Ok` would
    /// leave the caller believing a tempo map is installed that no audio block
    /// will ever read.
    #[test]
    fn installing_maps_without_an_engine_refuses() {
        let state = AppState::default();

        let error = crate::block_on_test(set_transport_maps(maps_payload(), &state))
            .expect_err("there is no engine to hold the maps");

        assert_eq!(error, "no native engine is running");
    }

    /// A batch the ring refused is not a fence, so the install must number one
    /// only once the push has been taken. Numbering above the send would run
    /// `batches_sent` ahead of the engine's `batches_applied` for the rest of
    /// the session: every later batch would report a number one past the count
    /// it is held against, `admittedBatch` would promise a drain that never
    /// comes, and the live automation writer would discard every snapshot it
    /// polls.
    #[test]
    fn a_refused_maps_push_numbers_no_fence() {
        use crate::commands::crumbs::CrumbsState;
        use crate::commands::graph::apply_graph_commands;

        let state = AppState::default();
        // A ring of one holds a single fence and nothing more, so the maps
        // batch has to grow it; with the retirement adoption channel gone that
        // growth fails, which is the engine's refusal — nothing pushed.
        let (engine, _command_rx, retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(1).unwrap();
        drop(retired_adoption_rx);
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let refusal = crate::block_on_test(set_transport_maps(maps_payload(), &state))
            .expect_err("a batch the ring will not take is not installed");
        assert!(
            refusal.contains("transport maps were not applied"),
            "got: {refusal}"
        );

        // One fence still fits the untouched ring, and it is the first fence of
        // the session: the refused install left the counter where it found it.
        let batch = crate::block_on_test(apply_graph_commands(
            serde_json::json!({ "schemaVersion": 1, "commands": [] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");
        assert_eq!(batch["application"], "applied");
        assert_eq!(
            batch["admittedBatch"].as_u64(),
            Some(1),
            "the first fence the engine will drain is this batch's, not the refused install's"
        );
    }

    /// The maps install publishes a fence of its own, outside the graph batch
    /// path, and both fences are numbered by the one counter the engine counts
    /// with. An install that sent its fence without numbering it would leave
    /// every later graph batch reporting a number the engine had already passed
    /// — the ledger would release writes the audio thread never popped, and a
    /// transport reading taken before a locate would pass for one taken after.
    #[test]
    fn installing_maps_numbers_its_fence_in_the_same_count_a_graph_batch_uses() {
        use crate::commands::crumbs::CrumbsState;
        use crate::commands::graph::apply_graph_commands;

        let state = AppState::default();
        let (engine, mut command_rx, _retired_adoption_rx) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().expect("the engine slot is free") = Some(engine);

        let applied = crate::block_on_test(set_transport_maps(maps_payload(), &state))
            .expect("the maps install onto a running engine");
        assert_eq!(
            applied.admitted_batch, 1,
            "the install numbered its own fence against a fresh ledger"
        );

        let mut fences = 0;
        while let Ok(command) = command_rx.pop() {
            if matches!(command, GraphCommand::BeginBatch { .. }) {
                fences += 1;
            }
        }
        assert_eq!(fences, 1, "one fence, the one the number is about");

        let batch = crate::block_on_test(apply_graph_commands(
            serde_json::json!({ "schemaVersion": 1, "commands": [] }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the batch resolves to a result");
        assert_eq!(batch["application"], "applied");
        assert_eq!(
            batch["admittedBatch"].as_u64(),
            Some(applied.admitted_batch + 1),
            "a graph batch is numbered after the install's fence, not over it"
        );
    }

    /// Every Fermenter reading reaches the wire widened and otherwise
    /// untouched, keyed by device id, with its fixed 128-sample scope.
    #[test]
    fn the_payload_carries_every_fermenter_reading_the_registry_holds() {
        let scope: [f32; 128] = std::array::from_fn(|index| index as f32 / 128.0);
        let readings: BTreeMap<String, FermenterReading> = [
            (
                "d-sounding".to_string(),
                FermenterReading {
                    active_voices: 3,
                    peak_l: 0.5,
                    peak_r: 0.25,
                    scope,
                },
            ),
            ("d-silent".to_string(), FermenterReading::default()),
        ]
        .into_iter()
        .collect();

        let payload = fermenter_telemetry_payload(readings);

        let sounding = payload
            .get("d-sounding")
            .expect("a sounding Fermenter reading was dropped");
        assert_eq!(sounding.active_voices, 3);
        assert_eq!(sounding.peak_l, 0.5);
        assert_eq!(sounding.peak_r, 0.25);
        assert_eq!(sounding.scope.len(), 128);
        assert_eq!(sounding.scope[0], 0.0);
        assert_eq!(sounding.scope[127], f64::from(scope[127]));

        let silent = payload
            .get("d-silent")
            .expect("a silent Fermenter reading was dropped");
        assert_eq!(silent.active_voices, 0);
        assert_eq!(silent.peak_l, 0.0);
        assert_eq!(silent.peak_r, 0.0);
        assert_eq!(silent.scope.len(), 128);
        assert!(silent.scope.iter().all(|sample| *sample == 0.0));
    }

    /// The hand-written frontend mirror is a wire contract: camelCase keys,
    /// the widened peaks and the 128-sample scope must all be present.
    #[test]
    fn fermenter_readings_cross_the_wire_with_camel_case_keys_and_128_scope_samples() {
        let scope: [f32; 128] = std::array::from_fn(|index| index as f32 / 128.0);
        let reading = FermenterReading {
            active_voices: 4,
            peak_l: 0.5,
            peak_r: f32::INFINITY,
            scope,
        };
        let position = transport_position_payload(
            TransportPositionSnapshot::default(),
            0.0,
            BTreeMap::new(),
            BTreeMap::new(),
            [(
                "d-ferm".to_string(),
                FermenterTelemetryPayload::from(reading),
            )]
            .into_iter()
            .collect(),
            48_000.0,
            true,
        );

        let wire = serde_json::to_value(&position).expect("position serializes");

        assert_eq!(
            wire["fermenterTelemetry"]["d-ferm"]["activeVoices"],
            serde_json::json!(4)
        );
        assert_eq!(
            wire["fermenterTelemetry"]["d-ferm"]["peakL"],
            serde_json::json!(0.5)
        );
        assert_eq!(
            wire["fermenterTelemetry"]["d-ferm"]["peakR"],
            serde_json::json!("Infinity")
        );
        let scope = wire["fermenterTelemetry"]["d-ferm"]["scope"]
            .as_array()
            .expect("the scope array reached the wire");
        assert_eq!(scope.len(), 128);
        assert_eq!(scope[127], serde_json::json!(f64::from(reading.scope[127])));
        assert!(EngineTransportPosition::default()
            .fermenter_telemetry
            .is_empty());
    }

    /// The engine transport reader carries the registry's Fermenter map, so a
    /// mapped native Fermenter appears in the poll even before its first
    /// window renders (as a zero reading, not an invented one).
    #[test]
    fn the_engine_position_carries_the_fermenter_map_the_registry_holds() {
        use crate::commands::crumbs::CrumbsState;
        use crate::commands::graph::apply_graph_commands;

        let state = AppState::default();
        let (engine, _commands, _retired) =
            daw_engine::engine_handle_for_command_capture(64).unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        let applied = crate::block_on_test(apply_graph_commands(
            serde_json::json!({
                "schemaVersion": 1,
                "commands": [{
                    "kind": "create-track-strip",
                    "trackId": "t-ferm",
                    "name": "Lead",
                    "state": {"gain": 1.0, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1},
                    "devices": [{ "id": "d-ferm", "type": "fermenter", "bypassed": false, "parameterValues": {} }],
                    "honorMuted": true,
                    "contributesAudio": true
                }]
            }),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the graph batch resolves to a result");
        assert_eq!(applied["application"], "applied", "{applied}");

        let position = crate::block_on_test(engine_transport_position(&state))
            .expect("the engine position is readable");

        let reading = position
            .fermenter_telemetry
            .get("d-ferm")
            .expect("the mapped Fermenter is missing from the transport map");
        assert_eq!(reading.active_voices, 0);
        assert_eq!(reading.peak_l, 0.0);
        assert_eq!(reading.peak_r, 0.0);
        assert_eq!(reading.scope.len(), 128);
        assert!(reading.scope.iter().all(|sample| *sample == 0.0));
    }
}
