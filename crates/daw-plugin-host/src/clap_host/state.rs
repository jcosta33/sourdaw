//! Per-instance CLAP host callback state and its editor packing helpers.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
#[cfg(unix)]
use std::sync::Arc;
use std::sync::OnceLock;

#[cfg(unix)]
use crate::clap_run_loop::ClapRunLoop;

use crate::parameter_events::signal_pending_parameter_flush;
use crate::traits::{EditorClosed, EditorVisibility, EditorWindowAsks, LatencyChangeNotifier};
use crate::traits::{PluginHostRequest, PluginHostRequestNotifier};

use super::signals::{
    signal_pending_editor_resize, signal_pending_latency_requery,
    signal_pending_main_thread_callback, signal_pending_tail_change,
};

/// The visibility slot's "nothing asked", and its two answers.
const NO_VISIBILITY_ASK: u8 = 0;
const SHOW_ASKED: u8 = 1;
const HIDE_ASKED: u8 = 2;

/// The closed slot's "not closed", and its two reports, ordered so that
/// `fetch_max` keeps the stronger one: an editor reported destroyed stays
/// destroyed whatever a second report says.
const NOT_CLOSED: u64 = 0;
const CLOSED_ALIVE: u64 = 1;
const CLOSED_DESTROYED: u64 = 2;
/// The low bits of a packed `closed` report that hold the report itself.
const CLOSED_REPORT_BITS: u32 = 2;

/// A `closed` report and the editor generation it was made against, in one
/// word: the generation above the report, so `fetch_max` keeps the newest
/// editor's report and, within one editor, destroyed over merely closed.
fn pack_editor_closed(generation: u64, report: u64) -> u64 {
    (generation << CLOSED_REPORT_BITS) | report
}

/// One editor size held in a single atomic, so the plugin's own callback can
/// state both dimensions without a lock and without tearing them apart.
///
/// Zero is the "nothing pending" value rather than a second flag beside it. It
/// is unambiguous because a request naming a zero dimension is refused before it
/// ever reaches this packing: a window with no area is not a size any plugin can
/// be drawn at.
pub(super) const fn pack_editor_size(width: u32, height: u32) -> u64 {
    ((width as u64) << 32) | height as u64
}

const fn unpack_editor_size(packed: u64) -> Option<(u32, u32)> {
    if packed == 0 {
        return None;
    }
    Some(((packed >> 32) as u32, packed as u32))
}

/// Per-instance host callback state, reachable from a plugin's host callbacks
/// through `clap_host::host_data`. Each `ClapWrapper` owns one of these and pins
/// its address into the host descriptor before the plugin is created.
///
/// It carries the latency-invalidation flag and the wake that turns it into a
/// push. A plugin signals that its reported latency changed via
/// `clap_host_latency.changed()` ([main-thread], which fires the notifier) or
/// `clap_host.request_restart()` ([thread-safe], which raises the wait-free
/// hint instead — see [`Self::flag_latency_requery`]); both leave
/// `latency_dirty` set. The control thread reacts by re-activating the plugin
/// and re-querying `clap_plugin_latency.get()` — CLAP forbids latency changes
/// while active, so a re-query must follow a deactivate/reactivate cycle, which
/// is exactly why the callback cannot do the work itself.
#[derive(Default)]
pub struct HostCallbackState {
    latency_dirty: AtomicBool,
    latency_notifier: OnceLock<LatencyChangeNotifier>,
    /// The editor size the plugin last asked for, packed by
    /// [`pack_editor_size`]. Zero means nothing is pending.
    pub(super) pending_editor_resize: AtomicU64,
    /// Whether an editor window that can be resized is currently installed.
    /// Written by the control path as the editor opens and closes; read
    /// lock-free by the plugin's own callback, which has to answer
    /// `request_resize` truthfully without taking a lock.
    editor_resize_available: AtomicBool,
    /// Whether the plugin has reported a state change that has not been
    /// consumed. Set from the plugin's own thread; cleared on the control path.
    state_dirty: AtomicBool,
    /// Whether the plugin has reported that its parameter list changed and the
    /// host has not re-enumerated since.
    parameters_rescan: AtomicBool,
    /// Whether the plugin has asked the host to call `params.flush()` and the
    /// host has not done so since.
    parameters_flush: AtomicBool,
    /// Whether the plugin has reported a new processing tail the host has not
    /// re-read. Set from `clap_host_tail.changed`, which CLAP marks
    /// `[audio-thread]`; cleared on the control path.
    tail_dirty: AtomicBool,
    /// Whether the plugin has asked the host to call `on_main_thread` on it
    /// and no control visit has since done so. Set by `clap_host
    /// .request_callback`; cleared by the carrier that makes the call.
    main_thread_callback_pending: AtomicBool,
    /// The newest show or hide the plugin asked of its editor window.
    editor_visibility_ask: AtomicU8,
    /// Whether the plugin reported its editor gone, and whether destroyed,
    /// packed by [`pack_editor_closed`] with the editor generation the report
    /// was made against. Zero means nothing is pending.
    editor_closed_ask: AtomicU64,
    /// Counts the editor windows installed on this instance. A `closed` report
    /// carries the count it read, so one made against an editor that has since
    /// been replaced cannot tear down its successor.
    pub(super) editor_generation: AtomicU64,
    /// Whether the plugin reported new resize constraints not yet re-read.
    editor_resize_hints_changed: AtomicBool,
    /// The wake fired for the asks CLAP marks `[main-thread]` — state-dirty
    /// and parameter-rescan — which a plugin raises where allocating is
    /// ordinary. It is installed when the native engine takes the instance;
    /// the `[thread-safe]` editor asks do not wait on it, because the editor
    /// drain serves an instance the engine has not taken as well.
    request_notifier: OnceLock<PluginHostRequestNotifier>,
    /// The timers and descriptors this instance registered through
    /// `clap.timer-support` and `clap.posix-fd-support`. Shared with the
    /// editor pump, which the wrapper joins once construction succeeds.
    #[cfg(unix)]
    run_loop: Arc<ClapRunLoop>,
}

impl std::fmt::Debug for HostCallbackState {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HostCallbackState")
            .field("latency_dirty", &self.latency_dirty.load(Ordering::Relaxed))
            .field(
                "has_latency_notifier",
                &self.latency_notifier.get().is_some(),
            )
            .field(
                "pending_editor_resize",
                &unpack_editor_size(self.pending_editor_resize.load(Ordering::Relaxed)),
            )
            .field(
                "editor_resize_available",
                &self.editor_resize_available.load(Ordering::Relaxed),
            )
            .field("state_dirty", &self.state_dirty.load(Ordering::Relaxed))
            .field(
                "parameters_rescan",
                &self.parameters_rescan.load(Ordering::Relaxed),
            )
            .field(
                "parameters_flush",
                &self.parameters_flush.load(Ordering::Relaxed),
            )
            .field(
                "main_thread_callback_pending",
                &self.main_thread_callback_pending.load(Ordering::Relaxed),
            )
            .field("tail_dirty", &self.tail_dirty.load(Ordering::Relaxed))
            .field(
                "editor_visibility_ask",
                &self.editor_visibility_ask.load(Ordering::Relaxed),
            )
            .field(
                "editor_closed_ask",
                &self.editor_closed_ask.load(Ordering::Relaxed),
            )
            .field(
                "editor_resize_hints_changed",
                &self.editor_resize_hints_changed.load(Ordering::Relaxed),
            )
            .field(
                "has_request_notifier",
                &self.request_notifier.get().is_some(),
            )
            .finish()
    }
}

impl HostCallbackState {
    /// This instance's CLAP run loop.
    #[cfg(unix)]
    pub fn run_loop(&self) -> &Arc<ClapRunLoop> {
        &self.run_loop
    }

    /// Install the wake fired on a latency change. First install wins; a second
    /// call changes nothing and reports `false` so the caller can flag the bug.
    pub fn set_latency_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        self.latency_notifier.set(notifier).is_ok()
    }

    /// Mark that the plugin's latency may have changed and must be re-queried
    /// after a deactivate/reactivate cycle, then wake the observer.
    ///
    /// The notifier is a channel send that allocates, so only a callback whose
    /// own CLAP annotation vouches for the raising thread may use this entry:
    /// `clap_host_latency.changed` is `[main-thread]` and passes.
    /// `request_restart` is `[thread-safe]` and must use
    /// [`Self::flag_latency_requery`] instead.
    pub fn mark_latency_dirty(&self) {
        self.latency_dirty.store(true, Ordering::Release);
        // Wake only after the flag is visible, so an observer this call wakes
        // always sees the dirt it is being woken for. `OnceLock::get` is
        // lock-free, so a plugin that (against spec) calls back from the audio
        // thread does not take a lock here.
        if let Some(notify) = self.latency_notifier.get() {
            notify();
        }
    }

    /// Whether a latency change is pending, without consuming it.
    pub fn is_latency_dirty(&self) -> bool {
        self.latency_dirty.load(Ordering::Acquire)
    }

    /// Atomically read-and-clear the latency-dirty flag. Returns `true` if a
    /// latency change was pending since the last call.
    pub fn take_latency_dirty(&self) -> bool {
        self.latency_dirty.swap(false, Ordering::AcqRel)
    }

    /// Record that the plugin's latency may have changed, without waking
    /// anything that allocates.
    ///
    /// This is [`Self::mark_latency_dirty`]'s recording half on its own: the
    /// flag is stored, the process-wide wait-free hint is raised, and the
    /// channel is not touched. It is the entry for a callback CLAP marks
    /// `[thread-safe]` — `request_restart` — which a plugin may call from
    /// inside `process()`, where the notifier's heap-copied instance id and
    /// channel node are a missed device period. The latency watcher services
    /// the hint on its control thread, which makes the same re-query the
    /// channel wake would have.
    pub fn flag_latency_requery(&self) {
        // Published before the hint, so a control pass the hint wakes always
        // finds the dirt it is being woken for.
        self.latency_dirty.store(true, Ordering::Release);
        signal_pending_latency_requery();
    }

    /// Clear the flag without reporting it. Used after a completed re-query to
    /// swallow a flag that the re-query's own reactivation provoked — the value
    /// just read already reflects it, so scheduling another cycle would loop.
    pub fn clear_latency_dirty(&self) {
        self.latency_dirty.store(false, Ordering::Release);
    }

    /// Install the wake fired for the asks CLAP marks `[main-thread]`. First
    /// install wins; a second call changes nothing and reports `false`, so the
    /// wake cannot be hijacked mid-life.
    ///
    /// The install is also the moment the instance joins the set the request
    /// watcher sweeps. A main-thread callback the plugin asked
    /// for before then had its hint raised while no sweep could find it, so the
    /// hint is raised again here and the ask is served on the next sweep rather
    /// than left until the plugin happens to ask again.
    pub fn set_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        if self.request_notifier.set(notifier).is_err() {
            return false;
        }
        if self.main_thread_callback_pending.load(Ordering::Acquire) {
            signal_pending_main_thread_callback();
        }
        true
    }

    /// State whether there is a host window the plugin's editor can be resized
    /// in. Control path only, either side of the editor's life.
    pub fn set_editor_resize_available(&self, available: bool) {
        if !available {
            // Withdraw first, so nothing further is accepted, then drop the size
            // asked for against the window that is going away.
            self.editor_resize_available.store(false, Ordering::Release);
            self.pending_editor_resize.store(0, Ordering::Release);
            return;
        }

        // Clearing on the way in narrows the race the withdrawal cannot close on
        // its own: a plugin thread that read availability just before the
        // withdrawal can still store its size after the clear above, and this
        // clear discards it. Safe to clear here because no request is accepted
        // until the flag below is set, and both calls are control path.
        //
        // It does not close the race. A plugin thread descheduled between its
        // availability read and its store — across the whole destroy, create and
        // open of the next editor — still lands a dead window's size on the new
        // one. Closing that needs the slot to carry which editor the size was
        // asked for; it is not closed because the interleaving requires
        // preemption spanning an entire editor lifecycle, and its outcome is one
        // wrong resize the plugin can ask again for.
        self.pending_editor_resize.store(0, Ordering::Release);
        self.editor_generation.fetch_add(1, Ordering::AcqRel);
        self.editor_resize_available.store(true, Ordering::Release);
    }

    /// Record an editor size the plugin asked for, and report whether it will
    /// actually be applied.
    ///
    /// Two ways it will not, and each is a `false` rather than a silent drop: a
    /// dimension with no area is not a size, and an editor with no host window
    /// has nothing to resize. A window is installed only on an instance the
    /// embedding host's editor drain serves, engine-owned or not yet attached,
    /// so the window is the whole gate: a dormant instance has no
    /// host-request wake yet and must still be answered.
    ///
    /// The recording is [`Self::request_parameters_flush`]'s discipline exactly:
    /// the packed size slot is the record, the process-wide hint is the wake,
    /// and the drain thread answers both — because CLAP marks
    /// `gui.request_resize` `[thread-safe & !floating]`, so a plugin may raise
    /// it from the audio thread, where the request-notifier channel's
    /// heap-allocated instance id and channel node are a missed device period.
    pub fn request_editor_resize(&self, width: u32, height: u32) -> bool {
        if width == 0 || height == 0 {
            return false;
        }
        if !self.editor_resize_available.load(Ordering::Acquire) {
            return false;
        }

        // Published before the hint, so the drain pass the hint wakes always
        // applies the size it is being woken for.
        self.pending_editor_resize
            .store(pack_editor_size(width, height), Ordering::Release);
        signal_pending_editor_resize();
        true
    }

    /// Record that the plugin asked for its editor window to be shown or
    /// hidden, and report whether it will be.
    ///
    /// The same gates and the same wait-free recording as
    /// [`Self::request_editor_resize`], for the same reason: CLAP marks
    /// `gui.request_show` and `gui.request_hide` `[thread-safe]`. The newest
    /// ask wins, because a hide the host has not reached yet is moot once the
    /// plugin asks to be shown again.
    pub fn request_editor_visibility(&self, visibility: EditorVisibility) -> bool {
        if !self.editor_resize_available.load(Ordering::Acquire) {
            return false;
        }

        let asked = match visibility {
            EditorVisibility::Show => SHOW_ASKED,
            EditorVisibility::Hide => HIDE_ASKED,
        };
        self.editor_visibility_ask.store(asked, Ordering::Release);
        signal_pending_editor_resize();
        true
    }

    /// Record that the plugin's editor ended on its own. CLAP marks
    /// `gui.closed` `[thread-safe]`, so this is atomics and the hint only.
    ///
    /// The generation is read first: a plugin thread that reads it, then
    /// stalls across the host closing this editor and opening the next, stores
    /// a report the take recognises as the old editor's.
    pub fn mark_editor_closed(&self, was_destroyed: bool) {
        let generation = self.editor_generation.load(Ordering::Acquire);
        self.record_editor_closed(generation, was_destroyed);
    }

    pub(super) fn record_editor_closed(&self, generation: u64, was_destroyed: bool) {
        let report = if was_destroyed {
            CLOSED_DESTROYED
        } else {
            CLOSED_ALIVE
        };
        self.editor_closed_ask
            .fetch_max(pack_editor_closed(generation, report), Ordering::AcqRel);
        signal_pending_editor_resize();
    }

    /// Record that the plugin's resize constraints changed. CLAP marks
    /// `gui.resize_hints_changed` `[thread-safe & !floating]`.
    pub fn mark_editor_resize_hints_changed(&self) {
        self.editor_resize_hints_changed
            .store(true, Ordering::Release);
        signal_pending_editor_resize();
    }

    /// Drop whatever the plugin asked of a previous editor's window, so none of
    /// it lands on the editor about to open.
    pub fn discard_editor_window_asks(&self) {
        let _ = self.take_editor_window_asks();
    }

    /// Whether the plugin asked for an editor size no one has applied yet.
    /// Reads without clearing.
    pub fn has_pending_editor_resize(&self) -> bool {
        self.pending_editor_resize.load(Ordering::Acquire) != 0
    }

    /// Whether the plugin has asked anything of its editor window that no one
    /// has taken yet. Reads without clearing.
    pub fn has_pending_editor_window_asks(&self) -> bool {
        self.editor_visibility_ask.load(Ordering::Acquire) != NO_VISIBILITY_ASK
            || self.editor_closed_ask.load(Ordering::Acquire) != NOT_CLOSED
            || self.editor_resize_hints_changed.load(Ordering::Acquire)
    }

    /// Read and clear everything the plugin asked of its editor window.
    pub fn take_editor_window_asks(&self) -> EditorWindowAsks {
        let visibility = match self
            .editor_visibility_ask
            .swap(NO_VISIBILITY_ASK, Ordering::AcqRel)
        {
            SHOW_ASKED => Some(EditorVisibility::Show),
            HIDE_ASKED => Some(EditorVisibility::Hide),
            _ => None,
        };
        let current = self.editor_generation.load(Ordering::Acquire);
        let packed = self.editor_closed_ask.swap(NOT_CLOSED, Ordering::AcqRel);
        let report = if packed >> CLOSED_REPORT_BITS == current {
            packed & ((1 << CLOSED_REPORT_BITS) - 1)
        } else {
            NOT_CLOSED
        };
        let closed = match report {
            CLOSED_DESTROYED => Some(EditorClosed {
                was_destroyed: true,
            }),
            CLOSED_ALIVE => Some(EditorClosed {
                was_destroyed: false,
            }),
            _ => None,
        };
        EditorWindowAsks {
            visibility,
            closed,
            resize_hints_changed: self
                .editor_resize_hints_changed
                .swap(false, Ordering::AcqRel),
        }
    }

    /// Record that the plugin asked the host to call `on_main_thread` on it.
    ///
    /// Two release stores and nothing else, for the same reason
    /// [`Self::request_parameters_flush`] has none: CLAP marks
    /// `request_callback` `[thread-safe]`, and plugins raise it from inside
    /// `process()` to hand work to the main thread, where the request-notifier
    /// channel's heap-copied instance id and channel node are a missed device
    /// period. The flag is the record, the
    /// process-wide hint is the wake, and the request watcher's sweep makes the
    /// call. The flag is read-and-clear, so a burst of asks before one control
    /// visit coalesces into a single `on_main_thread` call — enough for the
    /// contract: the call completes whatever the plugin parked on it.
    pub fn mark_main_thread_callback_requested(&self) {
        // Published before the hint, so a sweep the hint wakes always finds the
        // ask it is being woken for.
        self.main_thread_callback_pending
            .store(true, Ordering::Release);
        signal_pending_main_thread_callback();
    }

    pub(crate) fn main_thread_callback_pending(&self) -> bool {
        self.main_thread_callback_pending.load(Ordering::Acquire)
    }

    /// Atomically read-and-clear the pending main-thread callback request.
    pub fn take_main_thread_callback_requested(&self) -> bool {
        self.main_thread_callback_pending
            .swap(false, Ordering::AcqRel)
    }

    /// Atomically read-and-clear the size the plugin asked for, or `None` when
    /// nothing is pending.
    pub fn take_editor_resize(&self) -> Option<(u32, u32)> {
        unpack_editor_size(self.pending_editor_resize.swap(0, Ordering::AcqRel))
    }

    /// Record that the plugin's own state changed, then wake the observer.
    pub fn mark_state_dirty(&self) {
        self.state_dirty.store(true, Ordering::Release);
        if let Some(notify) = self.request_notifier.get() {
            notify(PluginHostRequest::StateDirty);
        }
    }

    /// Atomically read-and-clear the state-dirty flag.
    pub fn take_state_dirty(&self) -> bool {
        self.state_dirty.swap(false, Ordering::AcqRel)
    }

    /// Record that the plugin's parameter list changed, then wake the observer.
    ///
    /// The flags CLAP passes are not kept. Every one of them — values, text,
    /// info, all — is answered by the same act here, a full re-enumeration on
    /// the control thread, because this host holds no partial parameter model it
    /// could refresh a slice of. Storing a discriminator nothing reads would be
    /// a claim that the answer varies with it.
    pub fn mark_parameters_rescan(&self) {
        self.parameters_rescan.store(true, Ordering::Release);
        if let Some(notify) = self.request_notifier.get() {
            notify(PluginHostRequest::ParametersRescan);
        }
    }

    /// Atomically read-and-clear the parameter-rescan flag.
    pub fn take_parameters_rescan(&self) -> bool {
        self.parameters_rescan.swap(false, Ordering::AcqRel)
    }

    /// Record that the plugin wants `params.flush()` called.
    ///
    /// CLAP permits this thread-safe request outside the audio thread. Keep
    /// the request and process-wide wake as atomic stores.
    pub fn request_parameters_flush(&self) {
        self.parameters_flush.store(true, Ordering::Release);
        signal_pending_parameter_flush();
    }

    /// Whether the plugin has requested a flush without consuming the request.
    pub fn has_parameters_flush(&self) -> bool {
        self.parameters_flush.load(Ordering::Acquire)
    }

    /// Atomically read-and-clear the flush request.
    pub fn take_parameters_flush(&self) -> bool {
        self.parameters_flush.swap(false, Ordering::AcqRel)
    }

    /// Record that the plugin's processing tail changed.
    ///
    /// Two release stores and nothing else, for the same reason
    /// [`Self::request_parameters_flush`] has none: CLAP marks
    /// `clap_host_tail.changed` `[audio-thread]`, so a plugin raises it from
    /// inside `process()`, where copying an instance id onto the heap to wake a
    /// channel is a missed device period. The flag is the record and the
    /// process-wide hint is the wake.
    pub fn mark_tail_dirty(&self) {
        self.tail_dirty.store(true, Ordering::Release);
        signal_pending_tail_change();
    }

    /// Atomically read-and-clear the tail-dirty flag.
    pub fn take_tail_dirty(&self) -> bool {
        self.tail_dirty.swap(false, Ordering::AcqRel)
    }
}
