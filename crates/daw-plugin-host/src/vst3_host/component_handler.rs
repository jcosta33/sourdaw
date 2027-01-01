use crate::vst3_host::Vst3HostState;
use vst3::Class;
use vst3::Steinberg::Vst::{
    IComponentHandler, IComponentHandler2, IComponentHandler2Trait, IComponentHandlerTrait,
    ParamID, ParamValue,
};
use vst3::Steinberg::{
    int32, kInvalidArgument, kNotImplemented, kResultOk, tresult, FIDString, TBool,
};

// ── IComponentHandler ───────────────────────────────────────────────────

/// The handler a plugin's controller writes its edits and restart requests to.
pub struct Vst3ComponentHandler {
    state: std::sync::Arc<Vst3HostState>,
}

impl Vst3ComponentHandler {
    pub fn new(state: std::sync::Arc<Vst3HostState>) -> Self {
        Self { state }
    }
}

impl Class for Vst3ComponentHandler {
    type Interfaces = (IComponentHandler, IComponentHandler2);
}

impl IComponentHandlerTrait for Vst3ComponentHandler {
    /// The plugin opens an edit: every `performEdit` until the matching
    /// `endEdit` belongs to one continuous user gesture.
    ///
    /// Recorded in the same ordered queue as the values it brackets, because the
    /// bracket only means anything relative to them.
    unsafe fn beginEdit(&self, id: ParamID) -> tresult {
        self.state.record_gesture_begin(id);
        kResultOk
    }

    unsafe fn performEdit(&self, id: ParamID, value_normalized: ParamValue) -> tresult {
        if !value_normalized.is_finite() {
            return kInvalidArgument;
        }
        self.state.record_parameter_edit(id, value_normalized);
        kResultOk
    }

    unsafe fn endEdit(&self, id: ParamID) -> tresult {
        self.state.record_gesture_end(id);
        kResultOk
    }

    unsafe fn restartComponent(&self, flags: int32) -> tresult {
        self.state.record_restart(flags);
        kResultOk
    }
}

impl IComponentHandler2Trait for Vst3ComponentHandler {
    /// The plugin's own state changed somewhere `performEdit` does not cover —
    /// a preset loaded inside its editor, a mode switched behind a button — so
    /// the project holding it has unsaved changes.
    ///
    /// Flag and wake, nothing else: the wake reaches the project's dirty mark
    /// only from the control path, and this call arrives from inside the
    /// plugin. The same seam as the CLAP `mark_dirty` callback — the flag
    /// store is one lock-free, allocation-free atomic store; the wake itself
    /// may allocate, and may, because VST3 binds this interface to the
    /// controller's UI thread (mirroring CLAP's main-thread `mark_dirty`) — a
    /// spec-violating caller pays one bounded allocation, and nothing more.
    ///
    /// `state == false` says the plugin is no longer dirty. It records
    /// nothing: the seam is one-way, like CLAP's `mark_dirty`, which has no
    /// inverse. The project's dirty state aggregates every edit the session
    /// made, and one plugin's "clean" cannot unmark the others' unsaved work.
    unsafe fn setDirty(&self, state: TBool) -> tresult {
        if state != 0 {
            self.state.mark_state_dirty();
        }
        kResultOk
    }

    /// The remaining methods of the interface name services this host does not
    /// offer; `kNotImplemented` is the SDK's answer for those, and telling a
    /// plugin the truth beats having it wait on an open that never comes.
    unsafe fn requestOpenEditor(&self, _name: FIDString) -> tresult {
        kNotImplemented
    }

    unsafe fn startGroupEdit(&self) -> tresult {
        kNotImplemented
    }

    unsafe fn finishGroupEdit(&self) -> tresult {
        kNotImplemented
    }
}
