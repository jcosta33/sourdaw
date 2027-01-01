//! Processing-state transitions, the shared gate and the preallocated transport.

use super::super::instance::ClapWrapper;
use crate::traits::signal_pending_service_change;
use crate::traits::HostTransport;
use crate::traits::ProcessingGate;
use clap_sys::events::clap_event_header;
use clap_sys::events::clap_event_transport;
use clap_sys::events::CLAP_CORE_EVENT_SPACE_ID;
use clap_sys::events::CLAP_EVENT_TRANSPORT;
use clap_sys::events::CLAP_TRANSPORT_HAS_BEATS_TIMELINE;
use clap_sys::events::CLAP_TRANSPORT_HAS_SECONDS_TIMELINE;
use clap_sys::events::CLAP_TRANSPORT_HAS_TEMPO;
use clap_sys::events::CLAP_TRANSPORT_HAS_TIME_SIGNATURE;
use clap_sys::events::CLAP_TRANSPORT_IS_PLAYING;
use clap_sys::fixedpoint::CLAP_BEATTIME_FACTOR;
use clap_sys::fixedpoint::CLAP_SECTIME_FACTOR;
use clap_sys::plugin::clap_plugin;
use clap_sys::process::clap_process_status;
use clap_sys::process::CLAP_PROCESS_ERROR;
use std::mem;
use std::sync::Arc;

impl ClapWrapper {
    /// The processing gate shared with this plugin's runtime owner. Clone it to
    /// request a stop, or to observe whether one has been carried out, without
    /// holding the wrapper.
    pub fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    /// Supply the host timeline the next block hands the plugin.
    ///
    /// Refills the preallocated transport event in place, so this is safe to
    /// call from the audio thread immediately before `process`.
    pub fn set_transport(&mut self, transport: HostTransport) {
        super::fill_transport_event(&mut self.transport_scratch, transport);
        self.has_transport = true;
    }

    /// Carry out whatever processing-state transition the control thread asked
    /// for. **Audio thread only** — it is the caller's thread affinity that
    /// makes these CLAP calls legal.
    ///
    /// The runtime owner also calls this on a block it will not process, so an
    /// instance on its way out still leaves the processing state on the right
    /// thread.
    pub fn sync_processing_state(&mut self) {
        let wants = self.processing.wants_processing();
        if wants == self.processing.is_processing() {
            return;
        }

        if wants {
            let started = match self.plugin_callback(|plugin_ref| plugin_ref.start_processing) {
                // A plugin with no callback is always free to process; one that
                // is not loaded at all is not.
                // SAFETY: the instance's own callback, read by `plugin_callback` only
                // when `self.plugin` is non-null; this fn runs on the audio thread,
                // where CLAP places `start_processing`, on an activated instance.
                Some(start_processing) => unsafe { start_processing(self.plugin) },
                None => !self.plugin.is_null(),
            };
            if started {
                self.processing.mark_started();
                if self.start_refusal_signalled {
                    // A refused start has now succeeded: the slot is served
                    // again, and the control path publishes it.
                    self.start_refusal_signalled = false;
                    signal_pending_service_change();
                }
            }
            return;
        }

        if let Some(stop_processing) = self.plugin_callback(|plugin_ref| plugin_ref.stop_processing)
        {
            // SAFETY: the instance's own callback, read only when `self.plugin` is
            // non-null; called on the audio thread, where CLAP places
            // `stop_processing`, while the gate says the plugin is processing.
            unsafe { stop_processing(self.plugin) };
        }
        self.processing.mark_stopped();
    }

    /// Read one optional callback off the loaded plugin, or `None` when nothing
    /// is loaded. Keeps the null check in one place instead of at each use.
    pub(in crate::clap_wrapper) fn plugin_callback<Callback>(
        &self,
        select: impl FnOnce(&clap_plugin) -> Option<Callback>,
    ) -> Option<Callback> {
        if self.plugin.is_null() {
            return None;
        }
        // SAFETY: non-null (checked above); the live instance created in `new` and
        // owned by `self` until drop, so it outlives this borrow.
        select(unsafe { &*self.plugin })
    }

    /// Leave the processing state from a thread that is not the audio thread.
    ///
    /// Only correct when no further block will ever arrive — an unload, or a
    /// deactivate/reactivate cycle that holds the wrapper exclusively — because
    /// CLAP requires processing to have stopped before `deactivate`, and by then
    /// the audio thread has no way to do it. Prefer
    /// `ProcessingGate::request_stop` plus a block; this counts every time it
    /// has to step in, so the deviation stays visible.
    pub fn force_stop_processing_off_audio_thread(&mut self) {
        self.processing.request_stop();

        if !self.processing.is_processing() {
            // The audio thread already stopped it, or it never started.
            return;
        }

        if !self.plugin.is_null() {
            // SAFETY: non-null (checked above); the live instance owned by `self`.
            if let Some(stop_processing) = unsafe { (*self.plugin).stop_processing } {
                // SAFETY: the instance's own callback, matched as `Some`, on a plugin
                // still processing. Off the audio thread is the deviation documented
                // above; `&mut self` excludes a concurrent `process` on this instance.
                unsafe { stop_processing(self.plugin) };
            }
        }
        self.processing.mark_stopped();
        self.processing.count_off_audio_thread_stop();
    }
}

/// Whether a process status means the block's output is not the plugin's.
///
/// CLAP defines every other status as a success: `CONTINUE`,
/// `CONTINUE_IF_NOT_QUIET`, `TAIL` and `SLEEP` all describe whether the plugin
/// still has something to add. `TAIL` is recorded as the tail-mode observation
/// (`observe_tail_status`); this host changes nothing about its pumping for any
/// of them because it processes continuously.
pub(in crate::clap_wrapper) fn process_failed(status: clap_process_status) -> bool {
    status == CLAP_PROCESS_ERROR
}

/// A zeroed transport event with only its header filled, used as the
/// preallocated slot the audio thread refills in place.
pub(in crate::clap_wrapper) fn empty_transport_event() -> clap_event_transport {
    // SAFETY: `clap_event_transport` is a C struct of integers and floats, for all
    // of which all-zero bytes are valid.
    let mut transport: clap_event_transport = unsafe { mem::zeroed() };
    transport.header = clap_event_header {
        size: mem::size_of::<clap_event_transport>() as u32,
        time: 0,
        space_id: CLAP_CORE_EVENT_SPACE_ID,
        type_: CLAP_EVENT_TRANSPORT,
        flags: 0,
    };
    transport
}

/// Refill a preallocated transport event from the host timeline.
///
/// Writes every field in place — no allocation, safe to call from the audio
/// thread. Beat and second positions are CLAP fixed point, and the flags say
/// which fields carry meaning so a plugin does not read a zero as a real value.
pub(in crate::clap_wrapper) fn fill_transport_event(
    target: &mut clap_event_transport,
    source: HostTransport,
) {
    let mut flags = CLAP_TRANSPORT_HAS_TEMPO
        | CLAP_TRANSPORT_HAS_TIME_SIGNATURE
        | CLAP_TRANSPORT_HAS_BEATS_TIMELINE
        | CLAP_TRANSPORT_HAS_SECONDS_TIMELINE;
    if source.is_playing {
        flags |= CLAP_TRANSPORT_IS_PLAYING;
    }

    target.flags = flags;
    target.tempo = source.tempo;
    target.tempo_inc = 0.0;
    target.tsig_num = source.time_sig_num;
    target.tsig_denom = source.time_sig_denom;
    target.song_pos_beats = (source.song_pos_beats * CLAP_BEATTIME_FACTOR as f64) as i64;
    target.song_pos_seconds = (source.song_pos_seconds * CLAP_SECTIME_FACTOR as f64) as i64;
    // Loop and bar reporting are not modelled by the host yet; the flags above
    // deliberately omit CLAP_TRANSPORT_IS_LOOP_ACTIVE so these read as absent
    // rather than as a loop from bar zero to bar zero.
    target.loop_start_beats = 0;
    target.loop_end_beats = 0;
    target.loop_start_seconds = 0;
    target.loop_end_seconds = 0;
    target.bar_start = 0;
    target.bar_number = 0;
}
