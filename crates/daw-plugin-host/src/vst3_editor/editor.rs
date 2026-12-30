use std::ffi::c_void;
use std::ptr;
use std::sync::Arc;

use vst3::Steinberg::Vst::{IEditController, IEditControllerTrait, ViewType};
use vst3::Steinberg::{
    kResultOk, kResultTrue, FIDString, IPlugFrame, IPlugView, IPlugViewContentScaleSupport,
    IPlugViewContentScaleSupportTrait, IPlugViewTrait, ViewRect,
};
use vst3::{ComPtr, ComWrapper};

use crate::traits::EditorWindowResizer;

use super::error::EditorError;
use super::frame::{EditorFrameState, HostEditorFrame};
use super::session::{
    platform_states_content_scale, platform_view_type, view_units_per_logical_unit, EditorSession,
    EditorSize,
};

#[cfg(target_os = "linux")]
use crate::vst3_run_loop::{register_editor_run_loop, EditorRunLoopRegistration};

/// One open editor: the plugin's view, the host's frame, and the state they
/// share.
///
/// Field order is drop order and it is load-bearing: the view is released before
/// the frame it holds a pointer to.
pub struct Vst3Editor {
    view: ComPtr<IPlugView>,
    _frame: ComWrapper<HostEditorFrame>,
    state: Arc<EditorFrameState>,
    /// This editor's place in the set the host's UI loop services, held for as
    /// long as the editor is open.
    #[cfg(target_os = "linux")]
    run_loop_registration: Option<EditorRunLoopRegistration>,
}

impl Vst3Editor {
    /// Create the plugin's editor and attach it to a native window.
    ///
    /// The order is the SDK's own host's: ask whether the platform is supported,
    /// give the view its frame, state the content scale, learn the size, size the
    /// host window to it, attach, and read the size back — because a plugin is
    /// entitled to settle on a different size once it can see its parent.
    ///
    /// `scale_factor` is the display scale the host window was created at, which
    /// is what the view is told on the platforms whose `ViewRect` is physical
    /// pixels, and what every size crossing that boundary is converted by.
    ///
    /// # Safety
    /// `parent` is handed straight to the plugin, which parents its own child
    /// window to it, so the caller owes three things. It is a live native window
    /// handle of the kind this platform embeds — `NSView*` on macOS, `HWND` on
    /// Windows, an X11 window id on Linux — and not a handle of some other kind
    /// that happens to be a pointer. It stays alive for the whole life of the
    /// returned editor, because the plugin keeps drawing into it until the
    /// editor is dropped. And the call is made on the control path, where the
    /// runtime owner's claim serialises it against every other call into this
    /// plugin instance.
    pub unsafe fn open(
        controller: &ComPtr<IEditController>,
        parent: *mut c_void,
        plugin_name: &str,
        session: EditorSession,
        window: Option<EditorWindowResizer>,
        scale_factor: f64,
    ) -> Result<Self, EditorError> {
        if let Some(refusal) = session.refusal() {
            return Err(EditorError::SessionRefused {
                refusal,
                plugin_name: plugin_name.to_string(),
            });
        }
        let Some(view_type) = platform_view_type() else {
            return Err(EditorError::NoEmbeddingPath {
                plugin_name: plugin_name.to_string(),
            });
        };

        let view = create_editor_view(controller).ok_or_else(|| EditorError::NoEditor {
            plugin_name: plugin_name.to_string(),
        })?;

        // SAFETY: `view` was just created and is not attached; `parent` is the
        // native handle the window seam produced for this platform.
        unsafe {
            if view.isPlatformTypeSupported(view_type) != kResultTrue {
                return Err(EditorError::PlatformTypeUnsupported {
                    plugin_name: plugin_name.to_string(),
                });
            }
        }

        let state = Arc::new(EditorFrameState::new(window, scale_factor));
        if !state.adopt(&view) {
            return Err(EditorError::ViewIdentityUnanswered {
                plugin_name: plugin_name.to_string(),
            });
        }
        let frame = ComWrapper::new(HostEditorFrame {
            state: Arc::clone(&state),
        });
        let frame_pointer = frame
            .as_com_ref::<IPlugFrame>()
            .map(|borrowed| borrowed.as_ptr())
            .ok_or_else(|| EditorError::FrameUnavailable {
                plugin_name: plugin_name.to_string(),
            })?;

        // Before `attached`, always: a view laying itself out against its new
        // parent may resize immediately, and with no frame that request has
        // nowhere to go.
        // Every failure past the adoption disowns the frame, for the reason the
        // drop does: a plugin that holds the frame past the failure would
        // otherwise pass the ownership test against a view this function is
        // about to release.
        //
        // SAFETY: the frame outlives the view — it is released after it in this
        // type's field order — and `parent` is live for the editor's whole life.
        if unsafe { view.setFrame(frame_pointer) } != kResultOk {
            state.disown();
            return Err(EditorError::FrameRefused {
                plugin_name: plugin_name.to_string(),
            });
        }

        // Every failure past this point has to take the frame back off the view
        // before releasing it: a view left holding a pointer to a host object
        // whose last reference is about to drop can call into freed memory.
        // SAFETY: `view` is live, has just accepted its frame and is not yet
        // attached; `parent` is the caller's live native handle (this fn's
        // contract), which is everything `attach` requires.
        if let Err(error) = unsafe { attach(&view, &state, parent, view_type, plugin_name) } {
            state.disown();
            // SAFETY: the view is live and, on every path here, not attached.
            unsafe { view.setFrame(ptr::null_mut()) };
            return Err(error);
        }

        // An editor whose descriptors and timers nobody services never draws and
        // never answers a click, so it joins the set the host's UI loop pumps
        // the moment it is attached.
        #[cfg(target_os = "linux")]
        let run_loop_registration = Some(register_editor_run_loop(Arc::clone(state.run_loop())));

        Ok(Self {
            view,
            _frame: frame,
            #[cfg(target_os = "linux")]
            run_loop_registration,
            state,
        })
    }

    /// The size the editor is currently at, as last granted by either side of
    /// the handshake.
    pub fn size(&self) -> EditorSize {
        self.state.granted()
    }

    pub fn frame_state(&self) -> &Arc<EditorFrameState> {
        &self.state
    }

    /// Whether the view accepts a size the host chose.
    ///
    /// The host window's own resizability follows this answer: a view that says
    /// no gets a window the user cannot drag, which is what every established
    /// host does with a fixed-layout editor.
    pub fn can_resize(&self) -> bool {
        // SAFETY: control path only; the view is attached and live.
        unsafe { self.view.canResize() == kResultTrue }
    }

    /// Restate the display scale this editor runs at, and report the size its
    /// host window must take now.
    ///
    /// Both halves move together, and neither is optional. The view is told the
    /// new scale, which on the platforms whose `ViewRect` is physical pixels is
    /// the only way it can lay itself out at the right density; and the size is
    /// renegotiated, because the same rect is worth a different number of
    /// logical window units once the factor changes. A host that applied one
    /// without the other leaves the editor drawing at one density inside a
    /// window sized for another.
    ///
    /// A fixed-size editor is re-scaled too. Its rect does not change, but what
    /// that rect is worth to the window seam does, so the window still moves —
    /// it is only the negotiation that a view refusing `canResize` is spared.
    pub fn apply_content_scale(&self, scale_factor: f64) -> Result<EditorSize, EditorError> {
        self.state
            .set_view_units_per_logical(view_units_per_logical_unit(scale_factor));

        if platform_states_content_scale() {
            // SAFETY: control path only; `self.view` is retained for this
            // editor's life. Unlike the open path's application this one runs
            // against an attached view, which is the case the interface exists for.
            unsafe { apply_content_scale(&self.view, self.state.view_units_per_logical() as f32) };
        }
        // SAFETY: control path only; `self.view` is retained for this editor's
        // life, which is all `read_view_size` requires.
        let stated = unsafe { read_view_size(&self.view) }.ok_or(EditorError::NoSizeToRescale)?;

        let logical = self.state.to_logical(stated);
        if !self.can_resize() {
            self.state.resize_host_window(logical);
            self.state.record_granted(logical);
            return Ok(logical);
        }
        self.request_size(logical)
    }

    /// Resize the editor because the *host* wants a different size, stated in
    /// the logical units the window seam speaks.
    ///
    /// The plugin decides what it will accept: `canResize` says whether the
    /// question may be asked at all, and `checkSizeConstraint` rewrites the rect
    /// into one the view will actually run at. Both answers are honoured —
    /// forcing a size past either one is how an editor ends up drawing outside
    /// its window.
    pub fn request_size(&self, requested: EditorSize) -> Result<EditorSize, EditorError> {
        // SAFETY: control path only; `self.view` is retained for this editor's
        // life and attached from `open` until `Drop`.
        if unsafe { self.view.canResize() } != kResultTrue {
            return Err(EditorError::FixedSize);
        }

        if !self.state.begin_resize() {
            return Err(EditorError::ResizeInProgress);
        }
        // SAFETY: the resize guard was just taken, this is the control path, and
        // the view is attached from `open` until `Drop` — `negotiate_size`'s contract.
        let granted = unsafe { self.negotiate_size(requested) };
        self.state.end_resize();
        granted
    }

    /// Ask the view for a size, resize the window to what it allowed, and only
    /// then tell the view to move — the same order the plugin's own request
    /// takes, because a view told to move into a window that has not changed yet
    /// lays itself out against the old one.
    ///
    /// # Safety
    /// Called with the resize guard held, on the control path, with the view
    /// attached.
    unsafe fn negotiate_size(&self, requested: EditorSize) -> Result<EditorSize, EditorError> {
        let mut rect = self.state.to_view_units(requested).to_rect();
        // SAFETY: the view is attached and live (this fn's contract), and
        // `rect` is a local the plugin may rewrite for the call's duration.
        if unsafe { self.view.checkSizeConstraint(&mut rect) } != kResultTrue {
            return Err(EditorError::SizeRefused);
        }
        let constrained =
            EditorSize::from_rect(&rect).ok_or(EditorError::SizeConstrainedToNothing)?;
        let granted = self.state.to_logical(constrained);

        let previous = self.state.granted();
        self.state.resize_host_window(granted);
        // SAFETY: the view is attached and live with the resize guard held (this
        // fn's contract); `rect` is a live local.
        if unsafe { self.view.onSize(&mut rect) } != kResultOk {
            self.state.restore_granted(previous);
            return Err(EditorError::ConstrainedSizeRefused);
        }
        self.state.record_granted(granted);
        Ok(granted)
    }
}

impl Drop for Vst3Editor {
    /// Detach before release, and drop the frame last.
    ///
    /// `removed` is what un-parents the plugin's own child window; a view
    /// released while still attached leaves that window pointing at a host window
    /// that is about to go away. Clearing the frame afterwards means the plugin
    /// cannot call back into a host object whose last reference is about to drop.
    ///
    /// Before either of them the frame stops answering for the view and takes
    /// the resize guard. `setFrame(null)` is not on its own enough: a plugin may
    /// hold the frame past it, and a `resizeView` arriving on another thread —
    /// the Linux service thread, or the shell's — would otherwise run a whole
    /// handshake against a view this drop is releasing.
    ///
    /// The guard is what those two halves close between them. A frame call takes
    /// it before it asks whose view it holds, so a call that arrives after the
    /// disown finds the frame disowned, and one that got in first holds the
    /// guard this wait is blocked on. What the wait does not decide is the
    /// view's life: an admitted call has retained the view for its own duration,
    /// so giving up at the deadline costs this close its promptness rather than
    /// that call its vtable.
    fn drop(&mut self) {
        // The host's pump calls into handlers the editor registered, so this
        // editor leaves the pumped set — and waits out a pass already inside it
        // — before anything the editor owns is torn down.
        #[cfg(target_os = "linux")]
        drop(self.run_loop_registration.take());

        self.state.disown();
        let guarded = self.state.acquire_resize_guard_for_teardown();

        // SAFETY: `self.view` is retained until this value's fields drop, and
        // was attached by `open`; this is its one detach.
        unsafe { self.view.removed() };
        // SAFETY: the view is still retained; null is the VST3 way to clear the
        // frame, so the plugin cannot call back into it after this.
        unsafe { self.view.setFrame(ptr::null_mut()) };

        if guarded {
            self.state.end_resize();
        }
    }
}

/// Whether the plugin actually offers an editor.
///
/// VST3 has no cheaper question than this one: `createView` *is* the query, and a
/// null answer is the format's way of saying there is no editor. The view is
/// released immediately — it was never attached, so there is nothing to undo.
///
/// Creating that view is an editor call, so the caller carries this ask to the
/// thread that owns editor windows, exactly as it carries `open` and the rest;
/// see the module note for why no view-free derivation of the answer exists.
pub fn plugin_offers_an_editor(controller: &ComPtr<IEditController>) -> bool {
    create_editor_view(controller).is_some()
}

/// State the scale, learn the size, size the host window, and attach.
///
/// Split out of [`Vst3Editor::open`] so every way this can fail leaves through
/// one `Err`, which is the caller's single chance to take the frame back off the
/// view before it is released.
///
/// # Safety
/// The view is live, has its frame set, and is not yet attached. `parent` is the
/// native handle the window seam produced for this platform.
unsafe fn attach(
    view: &ComPtr<IPlugView>,
    state: &EditorFrameState,
    parent: *mut c_void,
    view_type: FIDString,
    plugin_name: &str,
) -> Result<(), EditorError> {
    if platform_states_content_scale() {
        // SAFETY: the view is live by this fn's contract.
        unsafe { apply_content_scale(view, state.view_units_per_logical() as f32) };
    }

    // A view that states no size yet is not a refusal: plugins exist that only
    // know their size once they can see a parent, so the pre-attach window
    // resize is skipped and the question asked again below.
    // SAFETY: the view is live by this fn's contract.
    let preferred = unsafe { read_view_size(view) }.map(|size| state.to_logical(size));
    if let Some(preferred) = preferred {
        state.record_granted(preferred);
        state.resize_host_window(preferred);
    }

    // SAFETY: the view is live, framed and not yet attached, and `parent` is a
    // live native handle of `view_type`'s kind — this fn's contract.
    if unsafe { view.attached(parent, view_type) } != kResultOk {
        return Err(EditorError::AttachRefused {
            plugin_name: plugin_name.to_string(),
        });
    }

    // A plugin may settle on a different size once it can see its parent, and the
    // window the host is about to show has to match.
    // SAFETY: the view is live by this fn's contract.
    let settled = unsafe { read_view_size(view) }.map(|size| state.to_logical(size));
    let Some(size) = settled.or(preferred) else {
        // The view is attached now, so the caller's `setFrame(null)` is no
        // longer enough on its own: the detach it owes has to run first.
        // SAFETY: the view is live and was attached just above; this is its
        // one detach.
        unsafe { view.removed() };
        return Err(EditorError::NoStatedSize {
            plugin_name: plugin_name.to_string(),
        });
    };
    state.record_granted(size);
    Ok(())
}

fn create_editor_view(controller: &ComPtr<IEditController>) -> Option<ComPtr<IPlugView>> {
    // SAFETY: control path only; the controller is live and initialised.
    let view = unsafe { controller.createView(ViewType::kEditor) };
    // SAFETY: `createView` returns null or an owned reference, which
    // `ComPtr::from_raw` adopts without an extra AddRef.
    unsafe { ComPtr::from_raw(view) }
}

/// # Safety
/// The view is live.
unsafe fn read_view_size(view: &ComPtr<IPlugView>) -> Option<EditorSize> {
    let mut rect = ViewRect {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    // SAFETY: the view is live by this fn's contract; `rect` is a live local
    // the plugin writes for the call's duration.
    if unsafe { view.getSize(&mut rect) } != kResultOk {
        return None;
    }
    EditorSize::from_rect(&rect)
}

/// # Safety
/// The view is live. Attached or not: the interface exists so that a host can
/// state a scale that changed under an editor that is already on screen.
unsafe fn apply_content_scale(view: &ComPtr<IPlugView>, scale: f32) {
    // A plugin that does not implement the interface has nothing to be told, and
    // that is not a failure: the scale is advice, and the editor still attaches.
    if let Some(scaling) = view.cast::<IPlugViewContentScaleSupport>() {
        // SAFETY: `scaling` is a live reference `queryInterface` just returned
        // on a view that is live by this fn's contract.
        unsafe { scaling.setContentScaleFactor(scale) };
    }
}
