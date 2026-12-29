//! Addressed parameter writes for hosted and built-in devices, plus the
//! built-in modulation and native-model dispatch.

use crate::scheduler::devices::registry::PluginCore;
use crate::timeline::DeviceParam;
use crate::timeline::DeviceParamTarget;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;

/// What one addressed parameter write did.
///
/// `Builtin` and `Unmapped` carry the Grinder native model a write displaced,
/// because a displaced model must leave the callback whether or not the write
/// itself was accepted.
pub(in crate::scheduler) enum DeviceParamWrite {
    /// A hosted plugin accepted the write and queued it for its next block.
    Hosted,
    /// A hosted plugin receives no block, so the write was dropped at the door.
    Dropped,
    /// A built-in body accepted the write.
    Builtin {
        /// The native model this write displaced, if any.
        retired_grinder_model: Option<NativePreparedNam>,
    },
    /// The write named the other kind of body, or the built-in refused it.
    Unmapped {
        /// The native model this write displaced, if any.
        retired_grinder_model: Option<NativePreparedNam>,
    },
}

impl PluginCore {
    /// Apply one addressed parameter write to this device.
    ///
    /// A built-in takes the value straight into its body and reports any
    /// Grinder native model the write displaced. A hosted plugin queues the
    /// write for its next block, or drops it when it receives no block.
    #[inline]
    pub(in crate::scheduler) fn write_device_param(
        &mut self,
        target: DeviceParamTarget,
        value: f64,
        sample_offset: u32,
        receives_no_block: bool,
    ) -> DeviceParamWrite {
        match (self, target) {
            // A hosted plugin only ever receives a write through a
            // process call, so a stamp queued on one no block reaches
            // is never drained: it holds the plugin's
            // pending-parameter queue non-empty, and a non-empty queue
            // refuses the plugin's state read (so a project save skips
            // its chunk) and every parameter poll (so its cache
            // freezes). Neither condition has to end on its own — a
            // detached effect stays detached until some chain claims it
            // again, which may be never — so the write can freeze the
            // instance for the rest of its life. The stamp is therefore
            // popped and dropped, on the same contract a bypassed or
            // detached device's `pending_midi` follows in the chain
            // arms and in the detached sweep: queued where nothing
            // consumes it is discarded, never banked.
            //
            // A `Builtin` stamp is deliberately not dropped. A built-in
            // holds its parameters in its own body, written here and
            // needing no process call to receive them, so the value has
            // to be current the moment the effect is un-bypassed or
            // placed on a chain again. A hosted plugin cannot be
            // written to at all until it is handed a block — that is
            // the whole of the asymmetry.
            //
            // Which is also why a body the callback runs into
            // discarded scratch ([`ActiveEffect::runs_discarded`])
            // never reaches this arm: it *is* handed a block, so its
            // queue drains on that block exactly as a chain member's
            // does.
            (Self::Native(_), DeviceParamTarget::Hosted { .. }) if receives_no_block => {
                DeviceParamWrite::Dropped
            }
            (Self::Native(plugin), DeviceParamTarget::Hosted { id }) => {
                if plugin.apply_parameter_on_audio_thread(id, value, sample_offset) {
                    DeviceParamWrite::Hosted
                } else {
                    DeviceParamWrite::Unmapped {
                        retired_grinder_model: None,
                    }
                }
            }
            (instance, DeviceParamTarget::Builtin(param)) => {
                let retired_grinder_model =
                    take_cleared_grinder_model(instance, param, value as f32);
                if apply_builtin_param(instance, param, value as f32) {
                    DeviceParamWrite::Builtin {
                        retired_grinder_model,
                    }
                } else {
                    DeviceParamWrite::Unmapped {
                        retired_grinder_model,
                    }
                }
            }
            // A stamp addressed at the other kind of body: the mapper resolves
            // the address from the device it is written at, so this is a
            // producer that lost track of what the effect id holds, not a value
            // the engine may guess at.
            (_, DeviceParamTarget::Hosted { .. }) => DeviceParamWrite::Unmapped {
                retired_grinder_model: None,
            },
        }
    }
}

/// Apply an addressed device parameter to the built-in body it names,
/// answering whether the address and the body agreed.
///
/// The name-to-address resolution happened control-side — [`DeviceParam`] for
/// knead's closed vocabulary, a shape check for an instrument's own — so
/// `false` here is not an unknown parameter but a producer that lost track of
/// what an effect id holds. The caller counts it rather than the engine
/// guessing which body the value was meant for.
pub(in crate::scheduler) fn take_cleared_grinder_model(
    instance: &mut PluginCore,
    param: DeviceParam,
    value: f32,
) -> Option<NativePreparedNam> {
    let DeviceParam::BuiltinNamed(name) = param else {
        return None;
    };
    let name = name.as_str();
    if name != Some("neuralModelSlot") && !(name == Some("neuralModelMode") && value <= 0.5) {
        return None;
    }
    let PluginCore::Grinder(body) = instance else {
        return None;
    };
    let old = body.swap_native_model(None);
    if let Some(model) = &old {
        model.lease.invalidate();
    }
    old
}

pub(in crate::scheduler) fn apply_builtin_param(
    instance: &mut PluginCore,
    param: DeviceParam,
    value: f32,
) -> bool {
    match (instance, param) {
        (PluginCore::Knead(engine), DeviceParam::ShiftSemitones) => {
            engine.set_shift_semitones(value);
            true
        }
        (PluginCore::Knead(engine), DeviceParam::RetuneSpeedMs) => {
            engine.set_retune_speed_ms(value);
            true
        }
        (PluginCore::Knead(engine), DeviceParam::FormantPreserve) => {
            engine.set_formant_preserve(value != 0.0);
            true
        }
        // A carrier with no str view names nothing any body answers to, so it
        // is refused like a name the body does not hold.
        (instance, DeviceParam::BuiltinNamed(name)) => match name.as_str() {
            Some(name) => apply_builtin_named_param(instance, name, value),
            None => false,
        },
        _ => false,
    }
}

/// [`apply_builtin_param`] for a name in a built-in body's own vocabulary.
pub(in crate::scheduler) fn apply_builtin_named_param(
    instance: &mut PluginCore,
    name: &str,
    value: f32,
) -> bool {
    match instance {
        PluginCore::Fermenter(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::GrandBoule(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Gluten(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Crust(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Grinder(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Bacteria(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::DutchOven(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Toaster(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Levain(body) => {
            body.set_param(name, value);
            true
        }
        PluginCore::Proof(body) => body.set_param(name, value),
        PluginCore::TransientShaper(body) => body.set_param(name, value),
        PluginCore::StockEq(body) => body.set_param(name, value),
        PluginCore::StockFilter(body) => body.set_param(name, value),
        PluginCore::StockGain(body) => body.set_param(name, value),
        PluginCore::StockDelay(body) => body.set_param(name, value),
        PluginCore::StockBitcrusher(body) => body.set_param(name, value),
        PluginCore::StockModulation(body) => body.set_param(name, value),
        PluginCore::Scoring(body) => {
            body.set_param(name, value);
            true
        }
        _ => false,
    }
}

/// Clear a Bacteria body's modulation-assignment table, answering whether the
/// id named one.
///
/// Mirrors [`apply_builtin_param`]'s law: an id naming any other body is a
/// producer that lost track of what the id holds, and the caller counts that
/// rather than the engine guessing which body the command was meant for.
pub(in crate::scheduler) fn apply_clear_mod_assignments(instance: &mut PluginCore) -> bool {
    match instance {
        PluginCore::Bacteria(body) => {
            body.clear_mod_assignments();
            true
        }
        _ => false,
    }
}

/// Add one row to a Bacteria body's modulation-assignment table, answering
/// whether the id named one.
///
/// Carries the row's own refusal from the engine (see
/// [`GraphCommand::AddModAssignment`]); the only thing this function itself
/// refuses is an id naming a body other than Bacteria.
pub(in crate::scheduler) fn apply_add_mod_assignment(
    instance: &mut PluginCore,
    source_id: u8,
    target_param: u16,
    amount: f32,
) -> bool {
    match instance {
        PluginCore::Bacteria(body) => {
            body.add_mod_assignment(source_id, target_param, amount);
            true
        }
        _ => false,
    }
}
