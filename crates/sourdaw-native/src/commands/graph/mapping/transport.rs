use super::super::ledger::QueueBudgets;
use super::units::{fader_max_gain, finite, master_gain_smoothing, seconds_to_frames};
use crate::commands::engine_transport::{
    transport_maps_commands, TransportMapsApplied, TransportMapsPayload,
};
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::scheduler::{GraphCommand, PanLaw};

const PAN_LAW_TIME_CONSTANT_SECONDS: f32 = 0.005;

pub(in crate::commands::graph) fn set_transport(
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
    budgets: &mut QueueBudgets,
    playing: &bool,
    position_seconds: &f64,
    locate: &bool,
) -> Result<(), GraphRefusal> {
    // Validated whether or not it is used: a position this side cannot
    // put on the frame grid is malformed however the producer means it
    // to be read, and refusing only when the seek is wanted would let
    // one shape of the command carry a number the other refuses.
    let frame = seconds_to_frames(*position_seconds, sample_rate, "set-transport position")?;
    // Playback state lands before the locate: a play→stop edge holds
    // every parameter where the last rendered frame left it, and the
    // seek that follows then drops whatever the move made stale — the
    // same order the engine's own laws compose in. The write carries
    // only what the graph owns (the transport ownership law in the
    // module header): `is_playing` and the song position. Tempo and
    // time signature stay with `GraphCommand::SetTransport`, untouched.
    ops.push(GraphCommand::SetTransportPlayback {
        is_playing: *playing,
        song_pos_seconds: *position_seconds,
    });
    if *locate {
        ops.push(GraphCommand::SeekFrames(frame));
        // The ledger mirrors the locate it just queued: the engine's
        // seek drops every queued write stamped at or past the target.
        budgets.apply_seek(frame);
    }
    Ok(())
}

pub(in crate::commands::graph) fn set_monitor_shadow(
    ops: &mut Vec<GraphCommand>,
    shadowed: &bool,
) -> Result<(), GraphRefusal> {
    // Nothing to validate and nothing to charge: the gate addresses no
    // strip, holds no stamp and queues no write. It is a mode the
    // callback reads at the device boundary.
    ops.push(GraphCommand::SetMonitorShadow(*shadowed));
    Ok(())
}

pub(in crate::commands::graph) fn set_master_gain(
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
    gain: &f64,
) -> Result<(), GraphRefusal> {
    // The fader law, minus the VCA the master has none of: the ceiling
    // is `fader_max_gain()` rather than unity, because the master
    // fader carries the same +6 dB of make-up gain a strip's does.
    let stored = finite(*gain, "set-master-gain gain")?;
    if stored < 0.0 {
        return Err(GraphRefusal::MasterGainNegative);
    }
    let value = (stored as f32).min(fader_max_gain());
    // No `touch`: the command names no strip, so there is no realized
    // chain for a report to observe. No `push_automation` either, and
    // not because the budget is being dodged — this is not an
    // automation write at all. It carries no frame and takes no slot in
    // any parameter's queue: the engine re-aims one smoother, which
    // holds a target rather than a schedule. Charging the automation
    // ledger for it would refuse batches the engine has room for.
    ops.push(GraphCommand::SetMasterGain {
        value,
        smoothing: master_gain_smoothing(sample_rate),
    });
    Ok(())
}

pub(in crate::commands::graph) fn set_pan_law(
    ops: &mut Vec<GraphCommand>,
    pan_law_db: &f64,
    smoothed: &bool,
) -> Result<(), GraphRefusal> {
    let pan_law = PanLaw::from_db(*pan_law_db).ok_or(GraphRefusal::InvalidPanLaw {
        pan_law_db: *pan_law_db,
    })?;
    ops.push(GraphCommand::SetPanLaw {
        pan_law,
        smoothing: smoothed.then_some(PAN_LAW_TIME_CONSTANT_SECONDS),
    });
    Ok(())
}

pub(in crate::commands::graph) fn set_transport_maps(
    sample_rate: f32,
    ops: &mut Vec<GraphCommand>,
    maps: &TransportMapsPayload,
) -> Result<TransportMapsApplied, GraphRefusal> {
    let (map_ops, applied) =
        transport_maps_commands(maps, sample_rate).map_err(GraphRefusal::TransportMaps)?;
    ops.extend(map_ops);
    Ok(applied)
}
