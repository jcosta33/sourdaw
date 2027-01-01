//! CLAP Host implementation — provides the `clap_host_t` and host extensions.
//!
//! The CLAP spec requires the host to provide callback function pointers
//! that plugins call for services like param changes, GUI resize, state dirty.

mod descriptor;
mod signals;
mod state;

#[cfg(test)]
mod tests;

static HOST_NAME: &[u8] = b"Sourdaw\0";
static HOST_VENDOR: &[u8] = b"Sourdaw Team\0";
static HOST_URL: &[u8] = b"https://sourdaw.app\0";
static HOST_VERSION: &[u8] = b"0.1.0\0";

/// Re-exported so every existing `clap_host::LatencyChangeNotifier` path still
/// resolves. The type itself is seam vocabulary — see [`crate::traits`].
pub use crate::traits::LatencyChangeNotifier;
pub use crate::traits::{PluginHostRequest, PluginHostRequestNotifier};

pub use descriptor::create_host_descriptor;
#[cfg(any(target_os = "linux", all(unix, test)))]
pub(crate) use descriptor::{HOST_POSIX_FD_SUPPORT, HOST_TIMER_SUPPORT};
pub use signals::{
    signal_pending_editor_resize, signal_pending_latency_requery,
    signal_pending_main_thread_callback, signal_pending_tail_change,
    take_pending_editor_resize_signal, take_pending_latency_requery_signal,
    take_pending_main_thread_callback_signal, take_pending_tail_change_signal,
};
#[cfg(test)]
pub(crate) use signals::{
    LATENCY_REQUERY_TEST_LOCK, MAIN_THREAD_CALLBACK_SIGNAL_TEST_LOCK, RESIZE_SIGNAL_TEST_LOCK,
    TAIL_SIGNAL_TEST_LOCK,
};
pub use state::HostCallbackState;
