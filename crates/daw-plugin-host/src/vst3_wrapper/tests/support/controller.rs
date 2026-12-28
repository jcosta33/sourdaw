//! Fake edit controller behavior and its COM interfaces.

use super::super::*;

/// The controller half of that same plugin.
pub(in crate::vst3_wrapper::tests) struct FakeController {
    pub(in crate::vst3_wrapper::tests) state: Arc<FakeState>,
}

impl Class for FakeController {
    type Interfaces = (IEditController, IConnectionPoint);
}

// ── Controller behaviour, shared by both shapes ─────────────────────────

pub(in crate::vst3_wrapper::tests) fn write_tchar(target: &mut [TChar], value: &str) {
    let mut written = 0;
    for (slot, character) in target.iter_mut().zip(value.encode_utf16()) {
        *slot = character;
        written += 1;
    }
    if written < target.len() {
        target[written] = 0;
    }
}

/// # Safety
/// `info` is null or points to a writable `ParameterInfo` no one else accesses during the call.
pub(in crate::vst3_wrapper::tests) unsafe fn controller_parameter_info(
    index: int32,
    info: *mut ParameterInfo,
) -> tresult {
    if info.is_null() {
        return kInvalidArgument;
    }
    let (id, title, flags, step_count) = match index {
        0 => (
            GAIN_PARAM,
            "Gain",
            ParameterFlags_::kCanAutomate | ParameterFlags_::kIsList,
            3,
        ),
        1 => (
            HIDDEN_PARAM,
            "Internal",
            ParameterFlags_::kCanAutomate | ParameterFlags_::kIsHidden,
            0,
        ),
        2 => (
            METER_PARAM,
            "Meter",
            ParameterFlags_::kCanAutomate | ParameterFlags_::kIsReadOnly,
            0,
        ),
        _ => return kInvalidArgument,
    };
    // SAFETY: `info` is non-null (checked above) and writable per this fn's contract.
    unsafe { (*info).id = id };
    // SAFETY: as above.
    unsafe { (*info).stepCount = step_count };
    // SAFETY: as above.
    unsafe { (*info).defaultNormalizedValue = 1.0 };
    // SAFETY: as above.
    unsafe { (*info).unitId = 0 };
    // SAFETY: as above.
    unsafe { (*info).flags = flags };
    // SAFETY: as above; the borrow ends when `write_tchar` returns.
    write_tchar(unsafe { &mut (*info).title }, title);
    // SAFETY: as above.
    write_tchar(unsafe { &mut (*info).shortTitle }, title);
    // SAFETY: as above.
    write_tchar(unsafe { &mut (*info).units }, "dB");
    kResultOk
}

macro_rules! fake_controller_impls {
    ($type:ty) => {
        impl IEditControllerTrait for $type {
            unsafe fn setComponentState(&self, state: *mut IBStream) -> tresult {
                #[cfg(feature = "engine-owned-command-fixture")]
                if self
                    .state
                    .refuses_controller_component_state
                    .load(Ordering::Acquire)
                {
                    return kResultFalse;
                }
                // SAFETY: `state` is the host's stream for this call: null or live; `from_raw` maps null to `None`.
                let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
                    return kInvalidArgument;
                };
                // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
                let bytes = unsafe { read_all(stream) };
                if self.state.restore_normalized_gain.load(Ordering::Acquire) {
                    let Ok(raw) = <[u8; 8]>::try_from(bytes.as_slice()) else {
                        return kResultFalse;
                    };
                    let value = f64::from_le_bytes(raw);
                    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                        return kResultFalse;
                    }
                    self.state
                        .controller_gain
                        .store(value.to_bits(), Ordering::Release);
                }
                *self
                    .state
                    .controller_saw_component_chunk
                    .lock()
                    .expect("chunk mutex") = bytes;
                kResultOk
            }

            unsafe fn setState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this call: null or live; `from_raw` maps null to `None`.
                let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
                    return kInvalidArgument;
                };
                // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
                let bytes = unsafe { read_all(stream) };
                *self.state.controller_chunk.lock().expect("chunk mutex") = bytes;
                kResultOk
            }

            unsafe fn getState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this call: null or live; `from_raw` maps null to `None`.
                let Some(stream) = (unsafe { ComRef::from_raw(state) }) else {
                    return kInvalidArgument;
                };
                // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
                unsafe {
                    write_all(
                        stream,
                        &self.state.controller_chunk.lock().expect("chunk mutex"),
                    )
                }
            }

            unsafe fn getParameterCount(&self) -> int32 {
                3
            }

            unsafe fn getParameterInfo(
                &self,
                param_index: int32,
                info: *mut ParameterInfo,
            ) -> tresult {
                #[cfg(test)]
                if param_index == 2 && self.state.refuse_meter_info.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                // SAFETY: `info` is the host's `getParameterInfo` out-parameter: null or writable.
                let result = unsafe { controller_parameter_info(param_index, info) };
                if result == kResultOk && self.state.meter_writable.load(Ordering::Acquire) {
                    // SAFETY: `kResultOk` means `info` is non-null and was just written.
                    unsafe { (*info).flags &= !ParameterFlags_::kIsReadOnly };
                }
                if param_index == 2 {
                    self.state.controller_reads.fetch_add(1, Ordering::AcqRel);
                    if self.state.retitles_during_read.load(Ordering::Acquire) > 0 {
                        self.state
                            .retitles_during_read
                            .fetch_sub(1, Ordering::AcqRel);
                        self.state.meter_writable.store(true, Ordering::Release);
                        self.state
                            .request_restart(RestartFlags_::kParamTitlesChanged);
                    }
                }
                result
            }

            unsafe fn getParamStringByValue(
                &self,
                id: ParamID,
                value_normalized: ParamValue,
                string: *mut [TChar; 128],
            ) -> tresult {
                self.state.text_requests.fetch_add(1, Ordering::AcqRel);
                if string.is_null() {
                    return kResultFalse;
                }
                if id != GAIN_PARAM {
                    // Refuses after writing text, so only the result keeps it from the host.
                    // SAFETY: `string` is non-null (checked above) and the host's writable String128.
                    write_tchar(unsafe { &mut *string }, "Refused");
                    return kResultFalse;
                }
                let text = format!("{value_normalized:.2} dB");
                // SAFETY: `string` is non-null (checked above) and the host's writable String128.
                write_tchar(unsafe { &mut *string }, &text);
                kResultOk
            }

            unsafe fn getParamValueByString(
                &self,
                _id: ParamID,
                _string: *mut TChar,
                _value_normalized: *mut ParamValue,
            ) -> tresult {
                kNotImplemented
            }

            unsafe fn normalizedParamToPlain(
                &self,
                _id: ParamID,
                normalized: ParamValue,
            ) -> ParamValue {
                normalized
            }

            unsafe fn plainParamToNormalized(&self, _id: ParamID, plain: ParamValue) -> ParamValue {
                plain
            }

            unsafe fn getParamNormalized(&self, id: ParamID) -> ParamValue {
                if id == GAIN_PARAM {
                    #[cfg(feature = "engine-owned-command-fixture")]
                    self.state
                        .normalized_getter_threads
                        .lock()
                        .expect("getter thread log")
                        .push(std::thread::current().id());
                    return self.state.controller_gain();
                }
                0.0
            }

            unsafe fn setParamNormalized(&self, id: ParamID, value: ParamValue) -> tresult {
                #[cfg(test)]
                {
                    if self
                        .state
                        .reenter_editor_on_setter
                        .swap(false, Ordering::AcqRel)
                    {
                        self.state.perform_edit_on(GAIN_PARAM, value);
                    }
                    if self.state.retitle_on_setter.swap(false, Ordering::AcqRel) {
                        self.state
                            .request_restart(RestartFlags_::kParamTitlesChanged);
                    }
                }
                #[cfg(any(test, feature = "engine-owned-command-fixture"))]
                if id == METER_PARAM && self.state.accept_meter_setter.load(Ordering::Acquire) {
                    return kResultOk;
                }
                if id != GAIN_PARAM {
                    return kInvalidArgument;
                }
                self.state
                    .controller_gain
                    .store(value.to_bits(), Ordering::Release);
                kResultOk
            }

            unsafe fn setComponentHandler(&self, handler: *mut IComponentHandler) -> tresult {
                let mut slot = self.state.handler.lock().expect("handler mutex");
                // SAFETY: `handler` is null or the host's live handler for this call; `from_raw` maps
                // null to `None`, and `to_com_ptr` takes the reference that keeps it alive.
                *slot = unsafe { ComRef::from_raw(handler) }.map(|handler| handler.to_com_ptr());
                kResultOk
            }

            unsafe fn createView(&self, name: FIDString) -> *mut IPlugView {
                let Some(editor) = self.state.editor.lock().expect("editor mutex").clone() else {
                    return ptr::null_mut();
                };
                // SAFETY: `name` is the host's `createView` argument: null or a NUL-terminated string live for the call.
                unsafe { editor.record_create_view(name) };
                new_fake_view(editor)
            }
        }
    };
}

fake_controller_impls!(FakeCombined);
fake_controller_impls!(FakeController);

impl IPluginBaseTrait for FakeController {
    unsafe fn initialize(&self, context: *mut FUnknown) -> tresult {
        self.state.initialize_calls.fetch_add(1, Ordering::AcqRel);
        // SAFETY: `context` is the pointer the host passed to `initialize`, as `remember_host` requires.
        unsafe { self.state.remember_host(context) };
        kResultOk
    }

    unsafe fn terminate(&self) -> tresult {
        self.state.terminate_calls.fetch_add(1, Ordering::AcqRel);
        kResultOk
    }
}

impl IConnectionPointTrait for FakeController {
    unsafe fn connect(&self, other: *mut IConnectionPoint) -> tresult {
        if other.is_null() {
            return kInvalidArgument;
        }
        self.state
            .controller_connects
            .fetch_add(1, Ordering::AcqRel);
        kResultOk
    }

    unsafe fn disconnect(&self, _other: *mut IConnectionPoint) -> tresult {
        self.state
            .controller_connects
            .fetch_sub(1, Ordering::AcqRel);
        kResultOk
    }

    unsafe fn notify(&self, message: *mut IMessage) -> tresult {
        // SAFETY: `message` is the host's message for this `notify` call: null or live.
        unsafe { record_notification(&self.state.controller_notifications, message) }
    }
}
