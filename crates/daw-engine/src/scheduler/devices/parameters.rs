//! Addressed built-in parameter, modulation and model dispatch.

use crate::scheduler::devices::registry::PluginCore;
use crate::timeline::DeviceParam;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;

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
