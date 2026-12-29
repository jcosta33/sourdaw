use super::super::registry::{DeviceEntry, GraphRegistry, StripKind};
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, TIMELINE_CHAIN_SLOT_BUDGET};
use daw_engine::timeline::{ChainEntry, DeviceKind, MAX_BUS_DEVICES, MAX_TRACK_DEVICES};

/// How a built-in body splices into a strip chain.
///
/// An instrument produces material of its own, which the chain sums in at the
/// device's place ([`DeviceKind::Generator`]); everything else processes the
/// signal it is handed in place.
pub(in crate::commands::graph) fn builtin_chain_kind(builtin: BuiltinEffectType) -> DeviceKind {
    if builtin.sounds_notes() {
        DeviceKind::Generator
    } else {
        DeviceKind::Effect
    }
}

/// Take one of the project's chain slots for `device_id`, or refuse by name.
///
/// The scheduler's effect table is shared by every population that registers
/// into it — the project's chain devices, engine-owned plugins, the crumbs
/// capture slot — and its timeline term is the chain-slot budget the strip
/// admission rules themselves enforce: tracks and buses are counted, and each
/// chain is capped per strip. This bound is the project-wide belt over those
/// per-strip caps: while they hold it is unreachable, and a device that slips
/// past them must still refuse here — refusing at map time is what turns a
/// device that would silently vanish into one that reports it could not be
/// added: the batch fails, its working registry clone is discarded, and no
/// chain entry is written.
///
/// An engine-owned plugin is charged here too, because it occupies a chain slot
/// exactly like any other device. Its *effect-table* headroom is not taken
/// here: `register_runtime_with_engine` took that at load
/// (`EngineHandle::ensure_effect_table_headroom`), which is why the splice
/// allocates nothing.
///
/// This bound covers the project's *devices* only, and it names the device that
/// hit it. The table is shared with the crumbs capture slot too, so the complete
/// ceiling is the engine's own ledger — `EngineHandle::send_graph_batch` admits
/// the whole batch against the whole population before it publishes anything,
/// and refuses it whole otherwise. Whichever bound is tighter fires first;
/// neither is the only one, and neither may be widened into a second partial
/// count.
pub(in crate::commands::graph) fn charge_chain_slot(
    registry: &GraphRegistry,
    device_id: &str,
) -> Result<(), GraphRefusal> {
    if registry.device_count() >= TIMELINE_CHAIN_SLOT_BUDGET {
        return Err(GraphRefusal::ChainSlotBudget {
            device_id: device_id.to_string(),
        });
    }
    Ok(())
}

/// How one device leaves its chain.
///
/// A device this registry built is removed and retired in one engine command:
/// a separate removal followed by a retirement would return the effect to the
/// master insert chain for any block a callback rendered between the two,
/// running a deleted device over the whole mix.
///
/// An engine-owned plugin is removed without being retired, because retiring it
/// would free an instance the plugin panel, its editor and its parameter path
/// are all still holding — `unload_plugin` owns that, through
/// `RemovePlugin`. The window the retiring form exists to close is
/// already shut for it from the other end: the engine homes a hosted plugin
/// detached, so releasing one puts it nowhere rather than on the master mix.
pub(in crate::commands::graph) fn remove_device_op(
    kind: StripKind,
    native_id: usize,
    device: &DeviceEntry,
) -> GraphCommand {
    match (kind, device.engine_owned()) {
        (StripKind::Track, false) => GraphCommand::RemoveTrackDeviceRetired {
            track_id: native_id,
            effect_id: device.native_effect_id(),
        },
        (StripKind::Track, true) => GraphCommand::RemoveTrackDevice {
            track_id: native_id,
            effect_id: device.native_effect_id(),
        },
        (StripKind::Bus, false) => GraphCommand::RemoveBusDeviceRetired {
            bus_id: native_id,
            effect_id: device.native_effect_id(),
        },
        (StripKind::Bus, true) => GraphCommand::RemoveBusDevice {
            bus_id: native_id,
            effect_id: device.native_effect_id(),
        },
    }
}

pub(in crate::commands::graph) fn strip_device_capacity(kind: StripKind) -> usize {
    match kind {
        StripKind::Track => MAX_TRACK_DEVICES,
        StripKind::Bus => MAX_BUS_DEVICES,
    }
}

pub(in crate::commands::graph) fn insert_device_op(
    kind: StripKind,
    native_id: usize,
    entry: ChainEntry,
    index: usize,
) -> GraphCommand {
    // The generator's input hold is built here, mapping-side, for the reason
    // every other line the graph runs is: the audio thread may not allocate.
    let hold = entry.input_hold();
    match kind {
        StripKind::Track => GraphCommand::InsertTrackDevice {
            track_id: native_id,
            entry,
            index,
            hold,
        },
        StripKind::Bus => GraphCommand::InsertBusDevice {
            bus_id: native_id,
            entry,
            index,
            hold,
        },
    }
}
