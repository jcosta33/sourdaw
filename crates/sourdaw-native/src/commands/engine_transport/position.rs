//! The engine transport snapshot and the position and telemetry projected
//! from it.

use std::collections::{BTreeMap, HashMap};

use daw_engine::scheduler::{
    FermenterReading, ScoringReading, StripPeak, TransportPositionSnapshot,
};

use crate::state::AppState;

use super::wire::{
    ClapAuxReturnReadinessPayload, EngineCaptureClock, EngineCaptureClockQuery,
    EngineTransportPosition, FermenterTelemetryPayload, TunerTelemetryPayload,
};

/// The engine's own snapshot, in the wire's units.
///
/// `rendering` is the render-callback liveness verdict
/// ([`daw_engine::EngineHandle::is_rendering`]), taken by the caller while it
/// still holds the engine lock this snapshot was read under. `running` on the
/// returned payload is exactly that verdict: an engine that exists but has
/// stopped rendering is not running, even though every other field here still
/// carries the last position the callback published before it stalled.
pub(super) fn transport_position_payload(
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
pub(super) fn tuner_telemetry_payload(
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
pub(super) fn fermenter_telemetry_payload(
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
pub(super) fn strip_peaks_payload(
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
