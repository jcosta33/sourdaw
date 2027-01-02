//! The VST3 backend tested against a VST3 plugin written in Rust.
//!
//! No `.vst3` binary is loaded. CI has none, and executing a third-party one
//! there would be exactly the thing the bounded scan worker exists to avoid — so
//! the fake below implements the same COM interfaces a real plugin does, and the
//! wrapper reaches it through the same factory call, the same `initialize`, the
//! same `setupProcessing`, and the same `process`. What is faked is the plugin,
//! not the path to it.

mod aux_outputs;
mod bus_activation;
mod bus_inactive;
mod bus_layout;
mod connection_messages;
mod detector_by_name;
mod editor_run_loop;
mod editor_view;
mod editor_window;
mod events;
mod host_parameter_queue;
mod host_stream;
mod identity;
mod latency_tail;
mod lifecycle;
mod midi_controllers;
mod parameter_delivery;
mod parameters;
mod process_refusal;
mod rt_path_allocation;
mod service_changes;
mod state;
mod support;
mod touch_service;

use super::*;
use crate::allocation_counter::allocation_count;
use crate::runtime::HostedRuntime;
use crate::traits::{
    service_change_hint_test_guard, take_pending_process_refusal_signal, PluginHostRequest,
    PROCESS_REFUSAL_HINT_TEST_LOCK,
};
use crate::vst3_bus_layout::permitted_programme_row;
use crate::vst3_host::tuid_from_guid;
use std::ffi::{CStr, CString};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, AtomicU32, AtomicU64, Ordering};
use std::thread::ThreadId;
use support::*;
use vst3::Steinberg::Vst::IMidiMapping;
use vst3::Steinberg::Vst::{
    BusInfo, BusInfo_::BusFlags_, BusTypes_, IComponentHandler, IComponentHandler2,
    IComponentHandler2Trait, IComponentHandlerTrait, IHostApplication, IHostApplicationTrait,
    IMessage, IMessageTrait, RestartFlags_, RoutingInfo, SpeakerArr, SpeakerArrangement, TChar,
};
use vst3::Steinberg::{
    char16, char8, int16, kNoInterface, kNotImplemented, kResultFalse, kResultTrue, tresult,
    uint32, FIDString, FUnknown, IPlugFrame, IPlugFrameTrait, IPlugView,
    IPlugViewContentScaleSupport, IPlugViewContentScaleSupportTrait, IPlugViewTrait,
    IPluginFactory2Trait, IPluginFactory3, IPluginFactory3Trait, PClassInfo, PClassInfo2,
    PClassInfoW, PFactoryInfo, TBool, ViewRect,
};
use vst3::{uid, ComRef};
