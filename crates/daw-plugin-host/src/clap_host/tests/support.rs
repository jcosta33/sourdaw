//! Shared CLAP host test fixtures: per-instance state and signal guards.

use super::*;

use std::ffi::c_void;
use std::sync::{Arc, Mutex};

/// Build a host descriptor whose `host_data` points at `state`, mimicking
/// how `ClapWrapper::new` pins per-instance state before plugin creation.
pub(super) fn host_with_state(state: &HostCallbackState) -> clap_host {
    let mut host = create_host_descriptor();
    host.host_data = (state as *const HostCallbackState) as *mut c_void;
    host
}

/// Arm a state so a resize request can be accepted: an open editor window
/// and an installed wake, recording what the wake was told.
pub(super) fn state_with_open_editor() -> (HostCallbackState, Arc<Mutex<Vec<PluginHostRequest>>>) {
    let state = HostCallbackState::default();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&requests);
    assert!(state.set_request_notifier(Box::new(move |request| {
        recorded.lock().expect("request log").push(request);
    })));
    state.set_editor_resize_available(true);
    (state, requests)
}

pub(super) fn resize_signal_guard() -> std::sync::MutexGuard<'static, ()> {
    RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
