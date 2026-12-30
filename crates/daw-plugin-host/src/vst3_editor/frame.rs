use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use vst3::Steinberg::{
    kInvalidArgument, kResultFalse, kResultOk, kResultTrue, tresult, FUnknown, IPlugFrame,
    IPlugFrameTrait, IPlugView, IPlugViewTrait, ViewRect,
};
use vst3::{Class, ComPtr, ComRef};

use crate::traits::EditorWindowResizer;

use super::session::{view_units_per_logical_unit, EditorSize};

#[cfg(target_os = "linux")]
use crate::vst3_run_loop::HostRunLoop;
#[cfg(target_os = "linux")]
use vst3::Steinberg::Linux::{
    FileDescriptor, IEventHandler, IRunLoop, IRunLoopTrait, ITimerHandler, TimerInterval,
};

/// How long teardown waits for a resize handshake already in flight.
///
/// The guarded section is one window resize and one `onSize`, so a handshake
/// that has not finished inside this is one the editor is not going to finish;
/// waiting longer would hang the close instead of ending it.
const RESIZE_GUARD_TEARDOWN_WAIT: Duration = Duration::from_millis(250);

/// The `FUnknown` pointer that *is* a COM object's identity.
///
/// COM defines identity on `FUnknown` and nowhere else. An object assembled by
/// multiple inheritance presents a different address for each interface it
/// implements, so two pointers to one object can compare unequal — which is why
/// no identity question in this backend compares interface pointers directly.
///
/// # Safety
/// `pointer` is null, or a live interface of the named type.
pub(crate) unsafe fn com_identity<I: vst3::Interface>(pointer: *mut I) -> Option<*mut FUnknown> {
    // SAFETY: by this fn's contract `pointer` is null, which `from_raw` maps to
    // `None`, or a live `I` for the duration of the borrow.
    unsafe { ComRef::from_raw(pointer) }?
        .cast::<FUnknown>()
        .map(|identity| identity.as_ptr())
}

/// Everything the frame owns on behalf of one open editor.
///
/// Held behind an `Arc` because the frame object the plugin calls into and the
/// [`Vst3Editor`](super::Vst3Editor) the host drives are two views onto the same state.
pub struct EditorFrameState {
    /// The view this frame belongs to, as the `FUnknown` that is its COM
    /// identity. Held as a bare pointer for identity only: the view holds the
    /// frame for its whole attached life, and retaining it back would be a cycle
    /// neither side ever breaks. Cleared before teardown, so a call arriving
    /// from another thread is refused rather than answered through a vtable the
    /// close is about to release.
    view: AtomicPtr<FUnknown>,
    /// How the host resizes the native window the view is drawn into.
    window: Mutex<Option<EditorWindowResizer>>,
    /// How many `ViewRect` units one logical window unit is worth here, as
    /// `f64` bits.
    ///
    /// Not fixed at open, and atomic because the frame the plugin calls into
    /// reads it from whatever thread the plugin called on: an editor whose
    /// window reaches a display of a different scale is restated through
    /// [`Vst3Editor::apply_content_scale`](super::Vst3Editor::apply_content_scale), and every size crossing this seam
    /// afterwards has to convert by the new factor.
    view_units_per_logical: AtomicU64,
    /// The size the host window is at, in logical units.
    granted_width: AtomicU32,
    granted_height: AtomicU32,
    /// Whether a resize handshake is running. See [`Self::begin_resize`].
    resizing: AtomicBool,
    /// Nested `resizeView` calls this frame has refused. Read by tests; the
    /// count is what distinguishes "the guard held" from "the plugin never
    /// asked".
    refused_nested_resizes: AtomicU32,
    #[cfg(target_os = "linux")]
    run_loop: Arc<HostRunLoop>,
}

impl EditorFrameState {
    pub(super) fn new(window: Option<EditorWindowResizer>, scale_factor: f64) -> Self {
        Self {
            view: AtomicPtr::new(ptr::null_mut()),
            window: Mutex::new(window),
            view_units_per_logical: AtomicU64::new(
                view_units_per_logical_unit(scale_factor).to_bits(),
            ),
            granted_width: AtomicU32::new(0),
            granted_height: AtomicU32::new(0),
            resizing: AtomicBool::new(false),
            refused_nested_resizes: AtomicU32::new(0),
            #[cfg(target_os = "linux")]
            run_loop: Arc::new(HostRunLoop::new()),
        }
    }

    /// Record which view this frame answers for, or report that the view will
    /// not state its own identity.
    pub(super) fn adopt(&self, view: &ComPtr<IPlugView>) -> bool {
        let Some(identity) = view.cast::<FUnknown>() else {
            return false;
        };
        self.view.store(identity.as_ptr(), Ordering::Release);
        true
    }

    /// Stop answering for the view. Every later frame call is refused.
    pub(super) fn disown(&self) {
        self.view.store(ptr::null_mut(), Ordering::Release);
    }

    fn owns(&self, view: *mut IPlugView) -> bool {
        let owned = self.view.load(Ordering::Acquire);
        if owned.is_null() || view.is_null() {
            return false;
        }
        // SAFETY: `view` is the pointer the plugin passed into this frame call,
        // so it is a live interface for the duration of the call.
        let asked = unsafe { com_identity(view) };
        asked.is_some_and(|asked| ptr::eq(owned.cast_const(), asked.cast_const()))
    }

    /// Take the resize guard, or report that a handshake is already running.
    ///
    /// Mutual exclusion for the whole frame, not a marker for one callstack: a
    /// request from another thread is refused exactly as a nested one is. Both
    /// refusals are wanted. A plugin is entitled to ask for another size from
    /// inside `onSize` — setting the content scale is one documented way it
    /// happens — and a host that answered each one would recurse until the stack
    /// ran out; refusing leaves the plugin at the size the outer handshake
    /// granted, which is a size it asked for. Two handshakes at once would
    /// interleave a window resize with somebody else's `onSize` and leave the
    /// window and the view at different sizes.
    ///
    /// Teardown takes the same guard, and a frame call takes it before it tests
    /// whose view it holds, so the guard is the admission point: a close either
    /// gets in first, and every later call finds the frame disowned, or it waits
    /// for the handshake that got in ahead of it.
    pub(super) fn begin_resize(&self) -> bool {
        !self.resizing.swap(true, Ordering::AcqRel)
    }

    /// Take the resize guard for teardown, waiting out a handshake in flight.
    ///
    /// Reports whether it was taken: past the deadline the close proceeds
    /// anyway, because a teardown that never returns is worse than one that
    /// overlaps a stuck handshake. It can proceed because the handshake retained
    /// the view for its own duration, so what the deadline bounds is how long a
    /// close waits, not whether the view survives the wait.
    pub(super) fn acquire_resize_guard_for_teardown(&self) -> bool {
        let deadline = Instant::now() + RESIZE_GUARD_TEARDOWN_WAIT;
        loop {
            if self.begin_resize() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    pub(super) fn end_resize(&self) {
        self.resizing.store(false, Ordering::Release);
    }

    pub(super) fn record_granted(&self, size: EditorSize) {
        self.granted_width.store(size.width, Ordering::Release);
        self.granted_height.store(size.height, Ordering::Release);
    }

    /// Put the window and the recorded size back where a refused handshake
    /// found them. A size with no area was never granted, so there is no window
    /// size to restore to.
    pub(super) fn restore_granted(&self, previous: EditorSize) {
        self.record_granted(previous);
        if previous.has_area() {
            self.resize_host_window(previous);
        }
    }

    pub(super) fn view_units_per_logical(&self) -> f64 {
        f64::from_bits(self.view_units_per_logical.load(Ordering::Acquire))
    }

    /// Restate the conversion every size crossing the window seam uses. Called
    /// with the new display scale, already reduced to this platform's factor.
    pub(super) fn set_view_units_per_logical(&self, units: f64) {
        self.view_units_per_logical
            .store(units.to_bits(), Ordering::Release);
    }

    pub(super) fn to_logical(&self, size: EditorSize) -> EditorSize {
        size.to_logical(self.view_units_per_logical())
    }

    pub(super) fn to_view_units(&self, size: EditorSize) -> EditorSize {
        size.to_view_units(self.view_units_per_logical())
    }

    pub(super) fn granted(&self) -> EditorSize {
        EditorSize {
            width: self.granted_width.load(Ordering::Acquire),
            height: self.granted_height.load(Ordering::Acquire),
        }
    }

    /// Resize the native window the view lives in, in logical units.
    ///
    /// Absent when the caller opened the editor without a window to resize —
    /// the scan worker and the tests both do — in which case the granted size is
    /// still recorded, because that is what the view is about to be told.
    pub(super) fn resize_host_window(&self, size: EditorSize) {
        let window = self.window.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(resize) = window.as_ref() {
            resize(size.width, size.height);
        }
    }

    pub fn refused_nested_resizes(&self) -> u32 {
        self.refused_nested_resizes.load(Ordering::Acquire)
    }

    #[cfg(target_os = "linux")]
    pub fn run_loop(&self) -> &Arc<HostRunLoop> {
        &self.run_loop
    }
}

/// The `IPlugFrame` a hosted view is given.
pub struct HostEditorFrame {
    pub(super) state: Arc<EditorFrameState>,
}

#[cfg(target_os = "linux")]
impl Class for HostEditorFrame {
    /// `IRunLoop` is answered on Linux and nowhere else, because it is the only
    /// platform whose editors have no event loop of their own: a plugin that
    /// cannot get one from the frame there never draws and never responds. On
    /// macOS and Windows the platform's own loop already runs the editor, and
    /// advertising a run loop would invite a plugin onto a path this host does
    /// not need to serve.
    type Interfaces = (IPlugFrame, IRunLoop);
}

#[cfg(not(target_os = "linux"))]
impl Class for HostEditorFrame {
    type Interfaces = (IPlugFrame,);
}

impl IPlugFrameTrait for HostEditorFrame {
    /// The plugin's own resize request, answered on this callstack.
    ///
    /// VST3 requires the whole handshake — host resizes its window, host calls
    /// `onSize` — to complete before this returns. Deferring it to a later turn
    /// of an event loop leaves the plugin drawing at the old size against a
    /// window that has already changed, which is the classic "editor content
    /// clipped after a preset change" symptom.
    ///
    /// The whole handshake is synchronous here, window included: the host window
    /// seam does not return until the shell has applied the size, so the window
    /// has already changed by the time `onSize` is delivered.
    ///
    /// A view that refuses the size it just asked for leaves the host holding a
    /// window it changed for nothing, so the refusal puts the window and the
    /// recorded size back before it is reported.
    unsafe fn resizeView(&self, view: *mut IPlugView, new_size: *mut ViewRect) -> tresult {
        if new_size.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `new_size` is non-null (checked above) and, per the
        // `IPlugFrame::resizeView` contract, points at the plugin's live rect
        // for the duration of this call.
        let Some(requested) = EditorSize::from_rect(unsafe { &*new_size }) else {
            return kInvalidArgument;
        };

        // The guard is taken before the frame is asked whose view this is. The
        // other order is a check followed by an act: a teardown landing between
        // the two would disown the frame and release the view while this call
        // was already past the only test that would have caught it.
        if !self.state.begin_resize() {
            self.state
                .refused_nested_resizes
                .fetch_add(1, Ordering::AcqRel);
            return kResultFalse;
        }

        if !self.state.owns(view) {
            self.state.end_resize();
            return kInvalidArgument;
        }
        // Retained, not borrowed, for as long as the handshake runs. A teardown
        // that gives up waiting for the guard releases its own reference while
        // `onSize` may still be running through this one, so the wait is a bound
        // on how long a close takes rather than on whether the view is alive.
        // SAFETY: `owns` just confirmed `view` is non-null and the view this
        // frame adopted, which the plugin keeps alive across its own call.
        let Some(view) = unsafe { ComRef::from_raw(view) }.map(|borrowed| borrowed.to_com_ptr())
        else {
            self.state.end_resize();
            return kInvalidArgument;
        };

        let previous = self.state.granted();
        let granted = self.state.to_logical(requested);
        self.state.resize_host_window(granted);
        self.state.record_granted(granted);

        // The plugin's own rect, origin included: `onSize` is told the rectangle
        // the view asked for, not a copy of its extent moved to the origin.
        // SAFETY: `view` is retained by the `ComPtr` above for this handshake,
        // and `new_size` is the plugin's non-null rect, live for this call.
        let accepted = unsafe { view.onSize(new_size) } == kResultOk;
        if !accepted {
            self.state.restore_granted(previous);
        }

        self.state.end_resize();
        if accepted {
            kResultTrue
        } else {
            kResultFalse
        }
    }
}

#[cfg(target_os = "linux")]
impl IRunLoopTrait for HostEditorFrame {
    unsafe fn registerEventHandler(
        &self,
        handler: *mut IEventHandler,
        fd: FileDescriptor,
    ) -> tresult {
        // SAFETY: `handler` is this `registerEventHandler` call's own argument,
        // which is exactly the contract the run loop method states.
        unsafe { self.state.run_loop.register_event_handler(handler, fd) }
    }

    unsafe fn unregisterEventHandler(&self, handler: *mut IEventHandler) -> tresult {
        // SAFETY: `handler` is this `unregisterEventHandler` call's own argument,
        // which is exactly the contract the run loop method states.
        unsafe { self.state.run_loop.unregister_event_handler(handler) }
    }

    unsafe fn registerTimer(
        &self,
        handler: *mut ITimerHandler,
        milliseconds: TimerInterval,
    ) -> tresult {
        // SAFETY: `handler` is this `registerTimer` call's own argument, which
        // is exactly the contract the run loop method states.
        unsafe { self.state.run_loop.register_timer(handler, milliseconds) }
    }

    unsafe fn unregisterTimer(&self, handler: *mut ITimerHandler) -> tresult {
        // SAFETY: `handler` is this `unregisterTimer` call's own argument, which
        // is exactly the contract the run loop method states.
        unsafe { self.state.run_loop.unregister_timer(handler) }
    }
}

#[cfg(test)]
mod tests;
