//! VST3 edit controller interface for the probe classes.

use crate::vst3_front::write_tchar;
use std::ptr;
use std::sync::atomic::Ordering;
use vst3::Steinberg::Vst::{
    IComponentHandler, IEditControllerTrait, ParamID, ParamValue, ParameterInfo,
    ParameterInfo_::ParameterFlags_, String128, TChar,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultOk, tresult, FIDString, IBStream, IPlugView,
};

use super::{Probe, ADDED_PARAM_ID, LEVEL_PARAM_ID, REFUSE_DETECTOR_PARAM_ID};

impl IEditControllerTrait for Probe {
    unsafe fn setComponentState(&self, _state: *mut IBStream) -> tresult {
        self.record_state_setter(b'V');
        kResultOk
    }

    unsafe fn setState(&self, _state: *mut IBStream) -> tresult {
        self.record_state_setter(b'E');
        kResultOk
    }

    unsafe fn getState(&self, _state: *mut IBStream) -> tresult {
        kResultOk
    }

    unsafe fn getParameterCount(&self) -> int32 {
        self.parameter_ids().count() as int32
    }

    unsafe fn getParameterInfo(&self, index: int32, info: *mut ParameterInfo) -> tresult {
        let Some(id) = usize::try_from(index)
            .ok()
            .and_then(|index| self.parameter_ids().nth(index))
        else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        info.id = id;
        let title = match id {
            ADDED_PARAM_ID => "Added",
            LEVEL_PARAM_ID => "Level",
            _ => "Trigger",
        };
        write_tchar(&mut info.title, title);
        write_tchar(&mut info.shortTitle, title);
        write_tchar(&mut info.units, "");
        info.stepCount = 0;
        info.defaultNormalizedValue = 0.0;
        info.unitId = 0;
        info.flags = ParameterFlags_::kCanAutomate as int32;
        kResultOk
    }

    unsafe fn getParamStringByValue(
        &self,
        _id: ParamID,
        _value_normalized: ParamValue,
        _string: *mut String128,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn getParamValueByString(
        &self,
        _id: ParamID,
        _string: *mut TChar,
        _value_normalized: *mut ParamValue,
    ) -> tresult {
        kNotImplemented
    }

    unsafe fn normalizedParamToPlain(&self, _id: ParamID, normalized: ParamValue) -> ParamValue {
        normalized
    }

    unsafe fn plainParamToNormalized(&self, _id: ParamID, plain: ParamValue) -> ParamValue {
        plain
    }

    unsafe fn getParamNormalized(&self, id: ParamID) -> ParamValue {
        Self::trigger_slot(id).map_or(0.0, |slot| {
            f64::from_bits(self.trigger_values[slot].load(Ordering::Relaxed))
        })
    }

    /// A trigger fires when its value crosses above one half.
    unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
        if id == REFUSE_DETECTOR_PARAM_ID {
            let Some(detector) = &self.detector else {
                return kInvalidArgument;
            };
            detector.refuse.store(value > 0.5, Ordering::Relaxed);
            return kResultOk;
        }
        let Some(slot) = Self::trigger_slot(id) else {
            return if id == ADDED_PARAM_ID && self.extra_parameter.load(Ordering::Relaxed) {
                kResultOk
            } else {
                kInvalidArgument
            };
        };
        let previous =
            f64::from_bits(self.trigger_values[slot].swap(value.to_bits(), Ordering::Relaxed));
        if previous <= 0.5 && value > 0.5 {
            self.trigger(id);
        } else if previous > 0.5 && value <= 0.5 {
            self.release(id);
        }
        kResultOk
    }

    unsafe fn setComponentHandler(&self, handler: *mut IComponentHandler) -> tresult {
        self.handler.store(handler, Ordering::Release);
        kResultOk
    }

    unsafe fn createView(&self, _name: FIDString) -> *mut IPlugView {
        ptr::null_mut()
    }
}
