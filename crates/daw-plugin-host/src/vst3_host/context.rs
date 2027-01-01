use crate::parameter_events::ProcessorReportProducer;
use crate::vst3_host::{MessageTarget, Vst3ComponentHandler, Vst3HostApplication, Vst3HostState};
use vst3::Steinberg::FUnknown;
use vst3::Steinberg::Vst::{IComponentHandler, IMessage, ParamID, ParamValue};
use vst3::{ComPtr, ComWrapper};

// ── The host objects one hosted plugin holds ────────────────────────────

/// The host context one hosted VST3 plugin is given, and the state behind it.
///
/// Owned by the wrapper (and by the scanner, which needs a host context to
/// `initialize` an instance at all). Every COM object here outlives the plugin
/// that holds a reference to it, which is what the ownership order in
/// `Vst3Wrapper` exists to guarantee.
pub struct Vst3HostContext {
    pub state: std::sync::Arc<Vst3HostState>,
    application: ComWrapper<Vst3HostApplication>,
    handler: ComWrapper<Vst3ComponentHandler>,
    processor_reports: ProcessorReportProducer,
}

impl Vst3HostContext {
    pub fn new() -> Self {
        let (state, processor_reports) = Vst3HostState::with_processor_producer();
        let state = std::sync::Arc::new(state);
        Self {
            application: ComWrapper::new(Vst3HostApplication),
            handler: ComWrapper::new(Vst3ComponentHandler::new(std::sync::Arc::clone(&state))),
            state,
            processor_reports,
        }
    }

    pub fn record_processor_output(
        &mut self,
        param_id: ParamID,
        value: ParamValue,
        observed: bool,
    ) {
        self.state
            .record_processor_output(param_id, value, observed, &mut self.processor_reports);
    }

    /// The `FUnknown` a plugin is `initialize`d with.
    ///
    /// Borrowed, not owned: `initialize` and `setComponentHandler` both retain
    /// what they are given if they need it, and handing them an owned reference
    /// would leak one per call.
    pub fn as_unknown(&self) -> *mut FUnknown {
        self.application
            .as_com_ref::<FUnknown>()
            .map(|pointer| pointer.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }

    /// The handler a controller is given through `setComponentHandler`.
    pub fn component_handler(&self) -> *mut IComponentHandler {
        self.handler
            .as_com_ref::<IComponentHandler>()
            .map(|pointer| pointer.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }

    /// Accept a message raised off the delivering thread. See
    /// [`Vst3HostState::take_deferred_messages`].
    pub fn defer_message(&self, target: MessageTarget, message: ComPtr<IMessage>) -> bool {
        self.state.defer_message(target, message)
    }
}

impl Default for Vst3HostContext {
    fn default() -> Self {
        Self::new()
    }
}
