//! The processing-state gate split between control-thread intent and
//! audio-thread truth.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

/// Ownership of a plugin's processing state, split by thread the way CLAP
/// splits it.
///
/// CLAP annotates `start_processing` and `stop_processing` `[audio-thread]`, so
/// neither may be called from the loader, the unload command, or a `Drop`. This
/// gate lets a control thread state an *intent* — "this plugin should (not) be
/// processing" — which the audio thread carries out on its next block, and lets
/// the control thread observe when that has happened.
///
/// Exclusive access to the wrapper does not substitute for thread affinity: a
/// plugin that gates real-time state on these callbacks cares which thread ran
/// them, not who else was excluded at the time.
///
/// One case cannot be served on the audio thread: a slot that has already left
/// the graph will never be handed another block, so nothing there can perform
/// the stop that must precede `deactivate`. That path calls
/// `force_stop_processing_off_audio_thread`, which counts itself so the
/// deviation is measurable rather than assumed rare.
///
/// The rule is a hosting rule, not a CLAP one — VST3 splits
/// `setActive`/`setProcessing` the same way — so the gate belongs to the seam.
#[derive(Debug, Default)]
pub struct ProcessingGate {
    /// Control-thread intent. Read by the audio thread each block.
    requested: AtomicBool,
    /// Audio-thread truth: `start_processing` returned true and has not been undone.
    active: AtomicBool,
    /// Stops performed off the audio thread because no further block was coming.
    off_audio_thread_stops: AtomicU32,
    /// How many times the intent has turned from stop to start. Wraps.
    starts_requested: AtomicU32,
}

impl ProcessingGate {
    /// Intent set by the loader once activation succeeds: the plugin should be
    /// processing as soon as the audio thread next runs it.
    pub fn request_start(&self) {
        if !self.requested.swap(true, Ordering::AcqRel) {
            self.starts_requested.fetch_add(1, Ordering::Release);
        }
    }

    /// Which start request the current intent belongs to. A changed value is a
    /// new start after a stop, even when no block ran between the two, so the
    /// audio thread reads it to tell one refusal episode from the next.
    pub fn start_request(&self) -> u32 {
        self.starts_requested.load(Ordering::Acquire)
    }

    /// Intent set before deactivate/destroy. Callable from any thread; performs
    /// no plugin call itself.
    pub fn request_stop(&self) {
        self.requested.store(false, Ordering::Release);
    }

    /// Whether the plugin is currently in the processing state.
    pub fn is_processing(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    /// Whether a requested stop has been carried out. A control thread waits on
    /// this after `request_stop` before it deactivates.
    pub fn has_stopped(&self) -> bool {
        !self.is_processing()
    }

    /// How many stops had to be performed off the audio thread.
    pub fn off_audio_thread_stops(&self) -> u32 {
        self.off_audio_thread_stops.load(Ordering::Acquire)
    }

    /// Whether the control thread currently wants this plugin processing.
    pub fn wants_processing(&self) -> bool {
        self.requested.load(Ordering::Acquire)
    }

    /// Whether a stop has been asked for but not yet carried out. The audio
    /// thread uses this to decide whether a block is worth a visit.
    pub fn has_pending_stop(&self) -> bool {
        !self.wants_processing() && self.is_processing()
    }

    /// A gate in the state a freshly loaded plugin reaches after its first
    /// audio block: wanted, and processing.
    ///
    /// Fixture-only. In production `active` is written by the audio thread and
    /// nothing else, which is the whole point of the split — so the setter that
    /// short-circuits that is not compiled into a normal build.
    #[cfg(feature = "engine-owned-command-fixture")]
    pub fn fixture_already_processing() -> Self {
        let gate = Self::default();
        gate.request_start();
        gate.mark_started();
        gate
    }

    /// Audio-thread truth, written by a format backend's process path and by
    /// nothing else. `pub(crate)` rather than private only because the backend
    /// now lives in a sibling module; it is not part of this crate's public
    /// surface and no control-path caller may reach it.
    pub(crate) fn mark_started(&self) {
        self.active.store(true, Ordering::Release);
    }

    pub(crate) fn mark_stopped(&self) {
        self.active.store(false, Ordering::Release);
    }

    pub(crate) fn count_off_audio_thread_stop(&self) {
        self.off_audio_thread_stops.fetch_add(1, Ordering::AcqRel);
    }
}
