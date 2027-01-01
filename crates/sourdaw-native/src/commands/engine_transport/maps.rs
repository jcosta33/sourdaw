//! Validation and projection of the transport's map payloads onto the
//! engine's frame grid.

use std::fmt;

use daw_engine::scheduler::{GraphCommand, LoopInstallMode};
use daw_engine::transport_map::{
    AuthoredLoopBounds, LoopRegion, TempoMap, TempoSegment, TimeSignatureMap, TimeSignatureSegment,
    TransportMapError, TransportMaps,
};

use crate::commands::graph::{finite, seconds_to_frames};
use crate::commands::graph_refusals::ValueRefusal;
use crate::state::AppState;

use super::wire::{
    LoopRegionPayload, TempoSegmentPayload, TimeSignatureSegmentPayload, TransportMapsApplied,
    TransportMapsPayload,
};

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
pub(super) fn tempo_segments(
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

pub(super) fn time_signature_segments(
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

pub(crate) fn loop_region(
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
    InvalidAuthoredLoop,
}

impl fmt::Display for TransportMapsRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Value(refusal) => refusal.fmt(f),
            Self::UnusableTempo(error) => write!(f, "tempo map is unusable: {error}"),
            Self::UnusableTimeSignature(error) => {
                write!(f, "time signature map is unusable: {error}")
            }
            Self::InvalidAuthoredLoop => write!(f, "authored loop bounds are invalid"),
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
    let authored = match payload.loop_region.and_then(|loop_| loop_.authored_bounds) {
        Some(bounds) => Some(
            AuthoredLoopBounds::new(bounds.start_beat, bounds.end_beat)
                .ok_or(TransportMapsRefusal::InvalidAuthoredLoop)?,
        ),
        None => None,
    };

    let maps = Box::new(TransportMaps {
        tempo,
        time_signature,
        sample_rate: rate,
    });
    let authored_loop_frames_match =
        authored.map(|bounds| maps.supports_loop_projection(region, bounds));
    let applied = TransportMapsApplied {
        sample_rate: rate,
        tempo_segments: maps.tempo.segment_count() as u32,
        time_signature_segments: maps.time_signature.segment_count() as u32,
        loop_enabled: region.active_end().is_some(),
        authored_loop_frames_match,
        // Stamped by whoever publishes the fence: a mapping that is never sent
        // has no fence number, and inventing one here would name a batch the
        // engine will never drain.
        admitted_batch: 0,
    };

    let commands = if authored.is_some() {
        vec![GraphCommand::InstallTransportMaps {
            maps,
            region,
            authored_loop: authored,
            mode: LoopInstallMode::KeepFrame,
        }]
    } else {
        vec![
            GraphCommand::SetTransportMaps(maps),
            GraphCommand::SetLoopRegion(region),
        ]
    };
    Ok((commands, applied))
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
