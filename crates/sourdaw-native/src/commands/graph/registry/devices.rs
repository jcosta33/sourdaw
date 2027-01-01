use super::state::GraphRegistry;
use super::strips::StripKind;
use daw_engine::scheduler::{
    BuiltinEffectType, FermenterTelemetry, GraphCommand, ScoringTelemetry,
};
use std::sync::Arc;

/// Where a chain device's effect came from.
///
/// Written at registration from what [`map_device`] actually built, and it is
/// the only such fact the entry keeps: ownership, note-store presence,
/// parameter vocabulary and bypass authority all follow from it, so none can
/// drift out of step with the others or with the body the engine holds.
///
/// The two borrowed origins are deliberately separate even though almost every
/// law reads them alike through [`Self::builtin`]. They part on exactly one
/// question — who writes the device's bypass — and a single "not a built-in"
/// flag could not answer it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(in crate::commands::graph) enum DeviceOrigin {
    /// An effect this registry allocated and the engine built, for a type it
    /// has a body for.
    Builtin(BuiltinEffectType),
    /// A plugin instance the plugin host loaded, which the chain borrows under
    /// the instance's own engine plugin id.
    Hosted,
    /// A Crumbs sampler runtime `commands::crumbs` created, which the chain
    /// borrows the same way.
    Crumbs,
}

impl DeviceOrigin {
    /// The built-in body this device is, or `None` for an instance the chain
    /// borrows.
    ///
    /// Every law that read `builtin: None` before the sampler had an origin of
    /// its own still reads exactly this, so adding the origin moved no device
    /// between populations.
    pub(in crate::commands::graph) fn builtin(self) -> Option<BuiltinEffectType> {
        match self {
            Self::Builtin(builtin) => Some(builtin),
            Self::Hosted | Self::Crumbs => None,
        }
    }
}

#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct DeviceEntry {
    pub(in crate::commands::graph::registry) native_effect_id: usize,
    pub(in crate::commands::graph::registry) strip_id: String,
    pub(in crate::commands::graph::registry) origin: DeviceOrigin,
    /// The reading handle of the scoring body this device is, and `None` for
    /// every other device.
    ///
    /// A tuner's detection is a value the audio thread computes and the panel
    /// displays, so it travels as atomics the body writes and the control
    /// thread reads, rather than as a message the callback would have to send.
    /// The handle is cloned off the core at registration, because the command
    /// that registers the body moves it onto the ring and that is the last
    /// moment this thread holds it.
    pub(in crate::commands::graph::registry) scoring_telemetry: Option<Arc<ScoringTelemetry>>,
    /// The meter and voice-count handle of the Fermenter body this device is,
    /// and `None` for every other device.
    ///
    /// Carried for the same reason as [`Self::scoring_telemetry`]: the body is
    /// moved onto the command ring at registration, so the registry keeps the
    /// handle it can read while the audio thread writes it.
    pub(in crate::commands::graph::registry) fermenter_telemetry: Option<Arc<FermenterTelemetry>>,
}

impl DeviceEntry {
    pub(in crate::commands::graph) fn new(
        native_effect_id: usize,
        strip_id: String,
        origin: DeviceOrigin,
        scoring_telemetry: Option<Arc<ScoringTelemetry>>,
        fermenter_telemetry: Option<Arc<FermenterTelemetry>>,
    ) -> Self {
        Self {
            native_effect_id,
            strip_id,
            origin,
            scoring_telemetry,
            fermenter_telemetry,
        }
    }

    pub(in crate::commands::graph) const fn native_effect_id(&self) -> usize {
        self.native_effect_id
    }

    pub(in crate::commands::graph) fn strip_id(&self) -> &str {
        &self.strip_id
    }

    pub(in crate::commands::graph) const fn origin(&self) -> DeviceOrigin {
        self.origin
    }

    pub(in crate::commands::graph) fn builtin(&self) -> Option<BuiltinEffectType> {
        self.origin.builtin()
    }

    /// Whether the effect id is an instance the engine already owns — a hosted
    /// plugin or a Crumbs sampler — rather than one this registry allocated.
    ///
    /// It decides how the device leaves a chain: an effect this registry built
    /// is retired with its removal, while a borrowed one is only released,
    /// because its lifetime belongs to the load or create that registered it
    /// and `unload_plugin` or `destroy_crumbs` is what frees it. Retiring one
    /// here would take a live instance's effect out from under the panel still
    /// driving it.
    pub(in crate::commands::graph) fn engine_owned(&self) -> bool {
        self.builtin().is_none()
    }

    /// Whether this device holds a note store, and so can be scheduled at.
    ///
    /// Store presence is decided at registration, by the command that built
    /// the device, so this reads what was registered rather than guessing from
    /// what the device might do with what lands in it. Every engine-owned
    /// device is registered by an `AddHostedPlugin`, which attaches a store
    /// unconditionally — whether that registration came from
    /// `EngineHandle::add_hosted_plugin` for a hosted plugin or from
    /// `commands::crumbs::register_crumbs_slot` for a sampler; a built-in is
    /// registered with one exactly when its type sounds notes.
    pub(in crate::commands::graph) fn note_sink(&self) -> bool {
        match self.builtin() {
            None => true,
            Some(builtin) => builtin.sounds_notes(),
        }
    }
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

impl GraphRegistry {
    pub(in crate::commands::graph) fn device(&self, device_id: &str) -> Option<&DeviceEntry> {
        self.devices.get(device_id)
    }

    pub(in crate::commands::graph) fn has_device(&self, device_id: &str) -> bool {
        self.devices.contains_key(device_id)
    }

    pub(in crate::commands::graph) fn device_count(&self) -> usize {
        self.devices.len()
    }

    pub(in crate::commands::graph) fn insert_device(
        &mut self,
        device_id: String,
        entry: DeviceEntry,
    ) {
        self.devices.insert(device_id, entry);
    }

    pub(in crate::commands::graph) fn insert_strip_device(
        &mut self,
        strip_id: &str,
        index: usize,
        device_id: &str,
    ) -> bool {
        let Some(strip) = self.strips.get_mut(strip_id) else {
            return false;
        };
        strip.device_ids.insert(index, device_id.to_string());
        true
    }

    pub(in crate::commands::graph) fn remove_device(&mut self, device_id: &str) {
        self.devices.remove(device_id);
    }

    pub(in crate::commands::graph) fn remove_strip_device(
        &mut self,
        strip_id: &str,
        device_id: &str,
    ) -> bool {
        let Some(strip) = self.strips.get_mut(strip_id) else {
            return false;
        };
        strip.device_ids.retain(|id| id != device_id);
        true
    }

    pub(in crate::commands::graph) fn hosted_effect_in_chain(&self, effect_id: usize) -> bool {
        self.devices.values().any(|placed| {
            placed.origin == DeviceOrigin::Hosted && placed.native_effect_id == effect_id
        })
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn set_device_origin(
        &mut self,
        device_id: &str,
        origin: DeviceOrigin,
    ) -> bool {
        let Some(device) = self.devices.get_mut(device_id) else {
            return false;
        };
        device.origin = origin;
        true
    }
}
