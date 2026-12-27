//! CLAP parameter enumeration, writes, text and flush.

use super::host_events::capture_output_events;
use super::host_events::NotingHeldReports;
use super::host_events::EMPTY_INPUT_EVENTS;
use super::instance::ClapWrapper;
use crate::parameter_events::PluginParameterEventQueue;
use clap_sys::ext::params::clap_param_info;
use clap_sys::ext::params::CLAP_PARAM_IS_STEPPED;
use std::sync::Arc;

/// Room for one parameter's value text; a longer answer is the plugin's to
/// truncate, and one that fills it without terminating reads as no text.
pub(super) const CLAP_PARAMETER_TEXT_CAPACITY: usize = 256;

/// The step count the seam reports for a CLAP parameter: 0 when continuous,
/// else the span of its range, at least 1 so a stepped parameter is never
/// read as continuous. A range with a non-finite end has no span to count, so
/// it is continuous too: a toggle over it would edit to a bound that is not a
/// number.
pub(super) fn clap_step_count(info: &clap_param_info) -> u32 {
    if info.flags & CLAP_PARAM_IS_STEPPED == 0 {
        return 0;
    }
    let span = info.max_value - info.min_value;
    if !span.is_finite() {
        return 0;
    }
    (span.round() as u32).max(1)
}

impl ClapWrapper {
    /// The queue this plugin's own parameter events land in. Clone it to drain
    /// without holding the wrapper.
    pub fn parameter_event_queue(&self) -> Arc<PluginParameterEventQueue> {
        Arc::clone(&self.parameter_events)
    }

    /// Answer a `clap_host_params.request_flush` by calling `params.flush()`.
    /// **Control path only.**
    ///
    /// CLAP splits `flush` by thread on the processing state: while the plugin
    /// is being handed blocks it is `[audio-thread]`, and the plugin's output
    /// comes back through `process()` anyway — so a request that arrives while
    /// processing is answered by doing nothing here and letting the next block
    /// carry it. Only the `!processing` case is this thread's to make.
    ///
    /// The flag is taken first and unconditionally: an ask answered by the audio
    /// path is answered, and leaving the flag set would flush again the moment
    /// the plugin stopped.
    pub fn flush_parameters_off_audio_thread(&mut self) -> bool {
        if !self.host_state.take_parameters_flush() {
            return false;
        }
        if self.processing.is_processing() {
            return false;
        }
        if self.params_ext.is_null() || self.plugin.is_null() {
            return false;
        }

        // SAFETY: non-null (checked above); `params_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let params = unsafe { &*self.params_ext };
        let Some(flush) = params.flush else {
            return false;
        };
        let captured = capture_output_events(&self.parameter_events);
        let mut noting = NotingHeldReports::new(captured, self.held_host_writes.waiting());
        let out_events = noting.list();
        // SAFETY: the extension's `flush`, matched as `Some`, on the live instance while
        // it is not processing (checked above), which CLAP makes a main-thread call; both
        // event lists outlive the call.
        unsafe { flush(self.plugin, &EMPTY_INPUT_EVENTS, &out_events) };
        // A value the plugin states here is newer than any held for it.
        let reported_held = noting.reported.get();
        self.held_host_writes.discard_marked(reported_held);
        true
    }
}
