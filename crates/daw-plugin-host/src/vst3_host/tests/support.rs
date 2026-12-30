use crate::parameter_events::PluginParameterEvent;
use crate::traits::{HostParameterUpdate, PluginHostRequest};
use crate::vst3_host::{Vst3AttributeList, Vst3HostContext, Vst3HostState, MAX_PARAMETER_GESTURES};
use std::sync::{Arc, Mutex};
use vst3::com_scrape_types::Unknown;
use vst3::Steinberg::Vst::{IComponentHandler, IComponentHandler2};
use vst3::{ComPtr, Interface};

thread_local! {
    static ATTRIBUTE_LIST_DROPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Counted per thread: each test runs on its own, and a COM release frees
/// its object synchronously on the releasing thread.
impl Drop for Vst3AttributeList {
    fn drop(&mut self) {
        ATTRIBUTE_LIST_DROPS.with(|drops| drops.set(drops.get() + 1));
    }
}

pub(super) fn attribute_list_drops() -> usize {
    ATTRIBUTE_LIST_DROPS.with(|drops| drops.get())
}

pub(super) fn drained(state: &Vst3HostState) -> Vec<HostParameterUpdate> {
    let mut buffer = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
    let count = state.drain_parameter_edits(&mut buffer);
    buffer[..count].to_vec()
}

pub(super) fn observed_events(state: &Vst3HostState) -> Vec<PluginParameterEvent> {
    let mut events = Vec::new();
    state.parameter_event_queue().drain(&mut events);
    events
}

/// A context whose state records every request its wake was told about,
/// the way the native watcher does.
pub(super) fn context_with_request_log() -> (Vst3HostContext, Arc<Mutex<Vec<PluginHostRequest>>>) {
    let context = Vst3HostContext::new();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&requests);
    assert!(context.state.set_request_notifier(Box::new(move |request| {
        recorded.lock().expect("request log").push(request);
    })));
    (context, requests)
}

/// The route a real controller takes to `setDirty`: the handler the host
/// handed it through `setComponentHandler`, queried for
/// `IComponentHandler2` like any plugin does.
pub(super) fn handler2(context: &Vst3HostContext) -> ComPtr<IComponentHandler2> {
    // SAFETY: the context owns the handler, so `component_handler()` is a live
    // COM object for the whole call.
    let queried = unsafe {
        IComponentHandler::query_interface(
            context.component_handler(),
            &IComponentHandler2::IID,
        )
    };
    let raw = queried.expect("the handler answers queryInterface for IComponentHandler2");
    // SAFETY: `query_interface` returned `raw` carrying one reference for the
    // caller, which the new `ComPtr` takes over.
    unsafe { ComPtr::from_raw(raw as *mut IComponentHandler2) }
        .expect("the queried pointer is an IComponentHandler2")
}
