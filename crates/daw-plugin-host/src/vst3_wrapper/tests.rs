//! The VST3 backend tested against a VST3 plugin written in Rust.
//!
//! No `.vst3` binary is loaded. CI has none, and executing a third-party one
//! there would be exactly the thing the bounded scan worker exists to avoid — so
//! the fake below implements the same COM interfaces a real plugin does, and the
//! wrapper reaches it through the same factory call, the same `initialize`, the
//! same `setupProcessing`, and the same `process`. What is faked is the plugin,
//! not the path to it.

#[cfg(test)]
mod bus_activation;
#[cfg(test)]
mod bus_inactive;
#[cfg(test)]
mod bus_layout;
#[cfg(test)]
mod connection_messages;
#[cfg(test)]
mod editor_run_loop;
#[cfg(test)]
mod editor_view;
#[cfg(test)]
mod editor_window;
#[cfg(test)]
mod events;
#[cfg(test)]
mod host_parameter_queue;
#[cfg(test)]
mod host_stream;
#[cfg(test)]
mod identity;
#[cfg(test)]
mod latency_tail;
#[cfg(test)]
mod lifecycle;
mod midi_controllers;
#[cfg(test)]
mod parameter_delivery;
#[cfg(test)]
mod parameters;
#[cfg(test)]
mod process_refusal;
#[cfg(test)]
mod rt_path_allocation;
#[cfg(test)]
mod service_changes;
#[cfg(test)]
mod state;
mod support;

use super::*;
#[cfg(test)]
use crate::allocation_counter::allocation_count;
#[cfg(test)]
use crate::runtime::HostedRuntime;
#[cfg(test)]
use crate::traits::{
    service_change_hint_test_guard, take_pending_process_refusal_signal, PluginHostRequest,
    PROCESS_REFUSAL_HINT_TEST_LOCK,
};
#[cfg(test)]
use crate::vst3_bus_layout::permitted_programme_row;
#[cfg(test)]
use crate::vst3_host::tuid_from_guid;
use std::ffi::CStr;
#[cfg(test)]
use std::ffi::CString;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, AtomicU32, AtomicU64, Ordering};
use std::thread::ThreadId;
use support::*;
use vst3::Steinberg::Vst::IMidiMapping;
use vst3::Steinberg::Vst::{
    BusInfo, BusTypes_, IComponentHandler, IComponentHandlerTrait, IHostApplication, IMessage,
    IMessageTrait, RestartFlags_, RoutingInfo, SpeakerArr, SpeakerArrangement, TChar,
};
#[cfg(test)]
use vst3::Steinberg::Vst::{
    BusInfo_::BusFlags_, IComponentHandler2, IComponentHandler2Trait, IHostApplicationTrait,
};
use vst3::Steinberg::{
    char16, char8, int16, kNoInterface, kNotImplemented, kResultFalse, kResultTrue, tresult,
    uint32, FIDString, FUnknown, IPlugFrame, IPlugFrameTrait, IPlugView,
    IPlugViewContentScaleSupport, IPlugViewContentScaleSupportTrait, IPlugViewTrait,
    IPluginFactory2Trait, IPluginFactory3, IPluginFactory3Trait, PClassInfo, PClassInfo2,
    PClassInfoW, PFactoryInfo, TBool, ViewRect,
};
use vst3::{uid, ComRef};

/// A feature-gated in-memory VST3 COM fixture for native command tests.
#[cfg(feature = "engine-owned-command-fixture")]
#[doc(hidden)]
pub struct NativeVst3CommandFixture {
    state: Arc<FakeState>,
}

#[cfg(feature = "engine-owned-command-fixture")]
impl NativeVst3CommandFixture {
    pub fn processor_gain(&self) -> f64 {
        self.state.processor_gain()
    }
    pub fn controller_gain(&self) -> f64 {
        self.state.controller_gain()
    }
    pub fn refuse_component_restore(&self, refuse: bool) {
        self.state
            .refuses_set_state
            .store(refuse, Ordering::Release);
    }
    pub fn state_for_gain(&self, gain: f64) -> Vec<u8> {
        encode_state(&gain.to_le_bytes(), b"")
    }
    /// Perform a fixture editor gesture through the real component handler.
    pub fn perform_editor_gesture(&self, value: f64) {
        self.state.perform_edit_on(GAIN_PARAM, value);
    }

    /// Ask the real fake-COM handler to reread controller parameter titles.
    pub fn request_parameter_titles_changed(&self) {
        self.state
            .request_restart(RestartFlags_::kParamTitlesChanged);
    }

    /// Permit the fake controller to accept meter values from the host.
    pub fn accept_meter_setter(&self) {
        self.state
            .accept_meter_setter
            .store(true, Ordering::Release);
    }

    /// Make the fake processor report a gain correction on the next block.
    pub fn report_gain_correction(&self, value: f64) {
        *self
            .state
            .output_reports
            .lock()
            .expect("processor report log") = vec![(GAIN_PARAM, value)];
    }

    /// Make the fake processor report distinct non-roster parameters.
    pub fn report_distinct_parameters(&self, count: usize) {
        *self
            .state
            .output_reports
            .lock()
            .expect("processor report log") = (0..count)
            .map(|index| {
                (
                    10_000 + u32::try_from(index).expect("fixture count fits"),
                    0.5,
                )
            })
            .collect();
    }

    /// Make the fake processor report its read-only meter on the next block.
    pub fn report_read_only_meter(&self, value: f64) {
        *self
            .state
            .output_reports
            .lock()
            .expect("processor report log") = vec![(METER_PARAM, value)];
    }

    pub fn refuse_controller_component_state(&self, refuse: bool) {
        self.state
            .refuses_controller_component_state
            .store(refuse, Ordering::Release);
    }
    pub fn take_normalized_getter_threads(&self) -> Vec<ThreadId> {
        std::mem::take(
            &mut *self
                .state
                .normalized_getter_threads
                .lock()
                .expect("getter thread log"),
        )
    }
}

/// Construct an activated split-component fixture with causal normalized state.
#[cfg(feature = "engine-owned-command-fixture")]
#[doc(hidden)]
pub fn native_vst3_command_fixture(initial: f64) -> (Vst3Wrapper, NativeVst3CommandFixture) {
    assert!(initial.is_finite() && (0.0..=1.0).contains(&initial));
    let state = FakeState::new();
    let wrapper = load(&state, SPLIT_COMPONENT_CID);
    state
        .processor_gain
        .store(initial.to_bits(), Ordering::Release);
    state
        .controller_gain
        .store(initial.to_bits(), Ordering::Release);
    state.restore_normalized_gain.store(true, Ordering::Release);
    (wrapper, NativeVst3CommandFixture { state })
}

#[cfg(all(test, feature = "engine-owned-command-fixture"))]
#[test]
fn command_fixture_split_state_causally_updates_both_halves_and_refuses() {
    let (mut wrapper, fixture) = native_vst3_command_fixture(0.2);
    wrapper.set_state(&fixture.state_for_gain(0.35)).unwrap();
    assert_eq!(fixture.processor_gain(), 0.35);
    assert_eq!(fixture.controller_gain(), 0.35);
    assert_eq!(wrapper.get_parameters()[0].value, 0.35);
    fixture.refuse_component_restore(true);
    assert!(wrapper.set_state(&fixture.state_for_gain(0.8)).is_err());
    assert_eq!(fixture.processor_gain(), 0.35);
    assert_eq!(fixture.controller_gain(), 0.35);
}

#[cfg(all(test, feature = "engine-owned-command-fixture"))]
#[test]
fn command_fixture_split_controller_refusal_preserves_ordinary_restore_result() {
    let (mut wrapper, fixture) = native_vst3_command_fixture(0.2);
    fixture.refuse_controller_component_state(true);
    wrapper.set_state(&fixture.state_for_gain(0.35)).unwrap();
    assert_eq!(fixture.processor_gain(), 0.35);
    assert_eq!(fixture.controller_gain(), 0.2);
    assert_eq!(wrapper.get_parameters()[0].value, 0.2);
    fixture.refuse_controller_component_state(false);
    wrapper.set_state(&fixture.state_for_gain(0.5)).unwrap();
    assert_eq!(fixture.controller_gain(), 0.5);
}
