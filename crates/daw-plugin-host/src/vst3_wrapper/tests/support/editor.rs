//! Fake editor, view, and window-handshake fixtures.

use super::super::*;

// ── The fake editor ─────────────────────────────────────────────────────

/// The answer this fake gives when nothing has asked it anything yet.
///
/// `kResultOk` is zero, so a default-initialised result field would read as a
/// host that answered "yes" to a question it was never asked.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) const NO_ANSWER: tresult = tresult::MIN;

/// Everything shared between the views one fake plugin creates, and everything
/// a test can observe about what the host did to its editor.
#[derive(Default)]
pub(in crate::vst3_wrapper::tests) struct FakeEditor {
    /// Every lifecycle call the host made, in order, and this view's own
    /// release. The order is the contract: `setFrame` before `attached`,
    /// `removed` before the release.
    pub(in crate::vst3_wrapper::tests) calls: Mutex<Vec<&'static str>>,
    /// The platform type strings the host named, in the order it named them.
    pub(in crate::vst3_wrapper::tests) platform_types: Mutex<Vec<String>>,
    /// The native handle the host attached this view to.
    pub(in crate::vst3_wrapper::tests) attached_to: AtomicPtr<std::ffi::c_void>,
    /// The frame the host installed, which is how this editor talks back.
    pub(in crate::vst3_wrapper::tests) frame: Mutex<Option<ComPtr<IPlugFrame>>>,
    /// The live view, so this editor can name itself in a `resizeView`.
    pub(in crate::vst3_wrapper::tests) view: AtomicPtr<IPlugView>,
    /// The size `getSize` reports.
    pub(in crate::vst3_wrapper::tests) size: Mutex<(u32, u32)>,
    /// The rect this editor occupies at a scale of 1, which is what a stated
    /// scale is applied to.
    pub(in crate::vst3_wrapper::tests) unscaled_size: Mutex<(u32, u32)>,
    /// An editor that states no size at all, whatever it is asked.
    pub(in crate::vst3_wrapper::tests) states_no_size: AtomicBool,
    /// An editor that only knows its size once it can see its parent, which
    /// several real ones are.
    pub(in crate::vst3_wrapper::tests) states_size_only_when_attached: AtomicBool,
    /// Whether `attached` has run, which is what the flag above keys off.
    pub(in crate::vst3_wrapper::tests) attached_yet: AtomicBool,
    /// The size `onSize` was last told.
    pub(in crate::vst3_wrapper::tests) on_size: Mutex<Option<(u32, u32)>>,
    /// Where the rect `onSize` was told sat, which a host that normalises the
    /// plugin's own rect to the origin loses.
    pub(in crate::vst3_wrapper::tests) on_size_origin: Mutex<Option<(int32, int32)>>,
    /// An editor that refuses to move to the size it is told.
    pub(in crate::vst3_wrapper::tests) refuses_on_size: AtomicBool,
    /// The origin of the rect this editor asks the host for.
    pub(in crate::vst3_wrapper::tests) ask_origin: Mutex<(int32, int32)>,
    /// A size this editor asks the host for from inside `attached`, which is
    /// where a real plugin discovers it needs one.
    pub(in crate::vst3_wrapper::tests) resize_from_attach: Mutex<Option<(u32, u32)>>,
    /// What the host answered that request with.
    pub(in crate::vst3_wrapper::tests) attach_resize_result: AtomicI32,
    /// Whether `resizeView` had already delivered `onSize` by the time it
    /// returned — the whole of what "synchronous, one callstack" means.
    pub(in crate::vst3_wrapper::tests) on_size_arrived_before_resize_view_returned: AtomicBool,
    /// The size the host's own window is holding right now.
    pub(in crate::vst3_wrapper::tests) host_window_size: Mutex<Option<(u32, u32)>>,
    /// What that window was holding at the instant `onSize` arrived.
    ///
    /// VST3 states the order outright: the host resizes its window, then tells
    /// the view what it granted. A host whose window seam only *queues* the
    /// resize reaches `onSize` with the old size still on the window, and this
    /// is the only field that can tell that apart from a host that applied it.
    pub(in crate::vst3_wrapper::tests) host_window_size_at_on_size: Mutex<Option<(u32, u32)>>,
    /// A size this editor asks for again from *inside* `onSize`. Taken rather
    /// than counted, so a host with no re-entrancy guard fails this test instead
    /// of exhausting the stack.
    pub(in crate::vst3_wrapper::tests) resize_from_on_size: Mutex<Option<(u32, u32)>>,
    /// What the host answered that nested request with.
    pub(in crate::vst3_wrapper::tests) nested_resize_result: AtomicI32,
    /// An editor that cannot be embedded on the platform the host offers.
    pub(in crate::vst3_wrapper::tests) refuses_platform: AtomicBool,
    /// An editor the host may not resize.
    pub(in crate::vst3_wrapper::tests) fixed_size: AtomicBool,
    /// The size `checkSizeConstraint` rewrites every request into.
    pub(in crate::vst3_wrapper::tests) constrained_to: Mutex<Option<(u32, u32)>>,
    /// An editor that refuses every host-initiated size outright.
    pub(in crate::vst3_wrapper::tests) refuses_constraints: AtomicBool,
    /// Every scale factor the host stated, in the order it stated them.
    pub(in crate::vst3_wrapper::tests) content_scales: Mutex<Vec<f32>>,
    pub(in crate::vst3_wrapper::tests) create_view_calls: AtomicI32,
    /// Every thread `createView` ran on, in order — which is what decides
    /// whether the editor-support probe was carried to the thread that owns
    /// editor windows or ran on whoever asked.
    pub(in crate::vst3_wrapper::tests) create_view_threads: Mutex<Vec<ThreadId>>,
}

impl FakeEditor {
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn sized(width: u32, height: u32) -> Arc<Self> {
        let editor = Arc::new(Self {
            nested_resize_result: AtomicI32::new(NO_ANSWER),
            attach_resize_result: AtomicI32::new(NO_ANSWER),
            ..Self::default()
        });
        *editor.size.lock().expect("size mutex") = (width, height);
        *editor.unscaled_size.lock().expect("size mutex") = (width, height);
        editor
    }

    pub(in crate::vst3_wrapper::tests) fn record(&self, call: &'static str) {
        self.calls.lock().expect("call log mutex").push(call);
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().expect("call log mutex").clone()
    }

    pub(in crate::vst3_wrapper::tests) fn call_count(&self) -> usize {
        self.calls.lock().expect("call log mutex").len()
    }

    pub(in crate::vst3_wrapper::tests) fn calls_since(&self, index: usize) -> Vec<&'static str> {
        self.calls.lock().expect("call log mutex")[index..].to_vec()
    }

    /// Where a call sits in the log, which is how order is asserted.
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn position_of(&self, call: &str) -> Option<usize> {
        self.calls().iter().position(|logged| *logged == call)
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn on_size(&self) -> Option<(u32, u32)> {
        *self.on_size.lock().expect("size mutex")
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn on_size_origin(&self) -> Option<(int32, int32)> {
        *self.on_size_origin.lock().expect("size mutex")
    }

    /// Whether this editor has a size to state yet.
    pub(in crate::vst3_wrapper::tests) fn states_nothing_yet(&self) -> bool {
        if self.states_no_size.load(Ordering::Acquire) {
            return true;
        }
        self.states_size_only_when_attached.load(Ordering::Acquire)
            && !self.attached_yet.load(Ordering::Acquire)
    }

    /// # Safety
    /// `name` is a `FIDString` the host passed, so it is null or a live C string.
    pub(in crate::vst3_wrapper::tests) unsafe fn record_create_view(&self, name: FIDString) {
        self.create_view_calls.fetch_add(1, Ordering::AcqRel);
        self.create_view_threads
            .lock()
            .expect("create-view thread log")
            .push(std::thread::current().id());
        if !name.is_null() {
            // SAFETY: `name` is non-null (checked above) and, per this fn's contract, a live C string.
            let name = unsafe { CStr::from_ptr(name) };
            self.platform_types
                .lock()
                .expect("platform type mutex")
                .push(format!("view:{}", name.to_string_lossy()));
        }
    }

    /// # Safety
    /// `value` is a `FIDString` the host passed, so it is null or a live C string.
    pub(in crate::vst3_wrapper::tests) unsafe fn record_platform_type(&self, value: FIDString) {
        if value.is_null() {
            return;
        }
        // SAFETY: `value` is non-null (checked above) and, per this fn's contract, a live C string.
        self.platform_types
            .lock()
            .expect("platform type mutex")
            .push(
                unsafe { CStr::from_ptr(value) }
                    .to_string_lossy()
                    .into_owned(),
            );
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn content_scales(&self) -> Vec<f32> {
        self.content_scales.lock().expect("scale mutex").clone()
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn create_view_threads(&self) -> Vec<ThreadId> {
        self.create_view_threads
            .lock()
            .expect("create-view thread log")
            .clone()
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn platform_types(&self) -> Vec<String> {
        self.platform_types
            .lock()
            .expect("platform type mutex")
            .clone()
    }

    /// Ask the host for a different size, the way a plugin does.
    ///
    /// # Safety
    /// Called from inside a host call on this editor's view, so the frame and
    /// the view are both live.
    pub(in crate::vst3_wrapper::tests) unsafe fn ask_host_for_size(
        &self,
        size: (u32, u32),
    ) -> tresult {
        let frame = self.frame.lock().expect("frame mutex").clone();
        let Some(frame) = frame else {
            return kResultFalse;
        };
        let (left, top) = *self.ask_origin.lock().expect("origin mutex");
        let mut rect = ViewRect {
            left,
            top,
            right: left + size.0 as int32,
            bottom: top + size.1 as int32,
        };
        // SAFETY: `frame` is the host frame this editor holds a reference to, and `view`
        // is this editor's live view (both per this fn's contract); `rect` is local.
        unsafe { frame.resizeView(self.view.load(Ordering::Acquire), &mut rect) }
    }
}

/// One `IPlugView`. Several may exist for one plugin — the host creates and
/// releases one just to find out whether there is an editor at all — so
/// everything observable lives in the shared [`FakeEditor`].
pub(in crate::vst3_wrapper::tests) struct FakeView {
    pub(in crate::vst3_wrapper::tests) editor: Arc<FakeEditor>,
}

impl Class for FakeView {
    type Interfaces = (IPlugView, IPlugViewContentScaleSupport);
}

/// A view that lays itself out at the density it is told, the way a real one
/// does: its `ViewRect` is physical pixels on the platforms that state a scale,
/// so the same editor occupies twice the rect at twice the scale.
///
/// Not recorded in the shared call log. This interface is only reachable on the
/// platforms whose `ViewRect` is physical, so logging it would make every
/// order-asserting test read differently on Windows and Linux than on macOS.
impl IPlugViewContentScaleSupportTrait for FakeView {
    unsafe fn setContentScaleFactor(&self, scale: f32) -> tresult {
        self.editor
            .content_scales
            .lock()
            .expect("scale mutex")
            .push(scale);
        let (width, height) = *self.editor.unscaled_size.lock().expect("size mutex");
        *self.editor.size.lock().expect("size mutex") = (
            (width as f32 * scale) as u32,
            (height as f32 * scale) as u32,
        );
        kResultOk
    }
}

impl Drop for FakeView {
    fn drop(&mut self) {
        self.editor.record("release");
    }
}

pub(in crate::vst3_wrapper::tests) fn new_fake_view(editor: Arc<FakeEditor>) -> *mut IPlugView {
    let Some(view) = ComWrapper::new(FakeView {
        editor: Arc::clone(&editor),
    })
    .to_com_ptr::<IPlugView>() else {
        return ptr::null_mut();
    };
    editor.view.store(view.as_ptr(), Ordering::Release);
    view.into_raw()
}

impl IPlugViewTrait for FakeView {
    unsafe fn isPlatformTypeSupported(&self, r#type: FIDString) -> tresult {
        self.editor.record("isPlatformTypeSupported");
        // SAFETY: `type` is the host's `FIDString` argument: null or a live C string.
        unsafe { self.editor.record_platform_type(r#type) };
        if self.editor.refuses_platform.load(Ordering::Acquire) {
            return kResultFalse;
        }
        kResultTrue
    }

    unsafe fn attached(&self, parent: *mut std::ffi::c_void, r#type: FIDString) -> tresult {
        self.editor.record("attached");
        // SAFETY: `type` is the host's `FIDString` argument: null or a live C string.
        unsafe { self.editor.record_platform_type(r#type) };
        self.editor.attached_to.store(parent, Ordering::Release);
        self.editor.attached_yet.store(true, Ordering::Release);

        let requested = self
            .editor
            .resize_from_attach
            .lock()
            .expect("resize mutex")
            .take();
        if let Some(size) = requested {
            let before = self.editor.call_count();
            // SAFETY: running inside the host's `attached` call on this view, so the
            // frame and view are live.
            let answer = unsafe { self.editor.ask_host_for_size(size) };
            self.editor
                .attach_resize_result
                .store(answer, Ordering::Release);
            // Read at the instant `resizeView` returned: a host that deferred
            // the handshake to a later turn of an event loop has not called
            // `onSize` yet, and this is where that shows.
            let delivered = self.editor.calls_since(before).contains(&"onSize");
            self.editor
                .on_size_arrived_before_resize_view_returned
                .store(delivered, Ordering::Release);
        }
        kResultOk
    }

    unsafe fn removed(&self) -> tresult {
        self.editor.record("removed");
        kResultOk
    }

    unsafe fn onWheel(&self, _distance: f32) -> tresult {
        kNotImplemented
    }

    unsafe fn onKeyDown(&self, _key: char16, _key_code: int16, _modifiers: int16) -> tresult {
        kNotImplemented
    }

    unsafe fn onKeyUp(&self, _key: char16, _key_code: int16, _modifiers: int16) -> tresult {
        kNotImplemented
    }

    unsafe fn getSize(&self, size: *mut ViewRect) -> tresult {
        if size.is_null() {
            return kInvalidArgument;
        }
        let (width, height) = if self.editor.states_nothing_yet() {
            (0, 0)
        } else {
            *self.editor.size.lock().expect("size mutex")
        };
        // SAFETY: `size` is non-null (checked above) and the host's writable out-parameter.
        unsafe {
            *size = ViewRect {
                left: 0,
                top: 0,
                right: width as int32,
                bottom: height as int32,
            }
        };
        kResultOk
    }

    unsafe fn onSize(&self, new_size: *mut ViewRect) -> tresult {
        if new_size.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `new_size` is non-null (checked above) and the host's live rect for this call.
        let right = unsafe { (*new_size).right };
        // SAFETY: as above.
        let left = unsafe { (*new_size).left };
        // SAFETY: as above.
        let bottom = unsafe { (*new_size).bottom };
        // SAFETY: as above.
        let top = unsafe { (*new_size).top };
        let size = ((right - left) as u32, (bottom - top) as u32);
        self.editor.record("onSize");
        *self
            .editor
            .host_window_size_at_on_size
            .lock()
            .expect("window size mutex") = *self
            .editor
            .host_window_size
            .lock()
            .expect("window size mutex");
        // SAFETY: `new_size` is still the host's live rect for this call.
        let origin_left = unsafe { (*new_size).left };
        // SAFETY: as above.
        let origin_top = unsafe { (*new_size).top };
        *self.editor.on_size_origin.lock().expect("size mutex") = Some((origin_left, origin_top));
        if self.editor.refuses_on_size.load(Ordering::Acquire) {
            return kResultFalse;
        }
        *self.editor.size.lock().expect("size mutex") = size;
        *self.editor.on_size.lock().expect("size mutex") = Some(size);

        let nested = self
            .editor
            .resize_from_on_size
            .lock()
            .expect("resize mutex")
            .take();
        if let Some(nested) = nested {
            // SAFETY: running inside the host's `onSize` call on this view, so the
            // frame and view are live.
            let answer = unsafe { self.editor.ask_host_for_size(nested) };
            self.editor
                .nested_resize_result
                .store(answer, Ordering::Release);
        }
        kResultOk
    }

    unsafe fn onFocus(&self, _state: TBool) -> tresult {
        kResultOk
    }

    unsafe fn setFrame(&self, frame: *mut IPlugFrame) -> tresult {
        if frame.is_null() {
            self.editor.record("clearFrame");
            *self.editor.frame.lock().expect("frame mutex") = None;
            return kResultOk;
        }
        self.editor.record("setFrame");
        // SAFETY: `frame` is non-null (checked above) and the host's live frame; `to_com_ptr`
        // takes the reference that keeps it alive.
        *self.editor.frame.lock().expect("frame mutex") =
            unsafe { ComRef::from_raw(frame) }.map(|frame| frame.to_com_ptr());
        kResultOk
    }

    unsafe fn canResize(&self) -> tresult {
        if self.editor.fixed_size.load(Ordering::Acquire) {
            return kResultFalse;
        }
        kResultTrue
    }

    unsafe fn checkSizeConstraint(&self, rect: *mut ViewRect) -> tresult {
        if rect.is_null() {
            return kInvalidArgument;
        }
        self.editor.record("checkSizeConstraint");
        if self.editor.refuses_constraints.load(Ordering::Acquire) {
            return kResultFalse;
        }
        if let Some((width, height)) = *self.editor.constrained_to.lock().expect("size mutex") {
            // SAFETY: `rect` is non-null (checked above) and the host's writable rect for this call.
            unsafe { (*rect).left = 0 };
            // SAFETY: as above.
            unsafe { (*rect).top = 0 };
            // SAFETY: as above.
            unsafe { (*rect).right = width as int32 };
            // SAFETY: as above.
            unsafe { (*rect).bottom = height as int32 };
        }
        kResultTrue
    }
}
