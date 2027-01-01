//! What a plugin says about its own parameters, carried off the thread it said
//! it on.
//!
//! A user turning a knob in a plugin's own editor produces two different
//! arrivals, and neither may do real work where it lands:
//!
//! * while the plugin is processing, the values come back through
//!   `clap_process.out_events`, which is the audio thread;
//! * while it is not, the plugin asks the host to call `params.flush()` and the
//!   values come back through that call's output list, which is the control
//!   thread.
//!
//! Both write into [`PluginParameterEventQueue`], a fixed-capacity lock-free
//! ring the control path drains (its MPSC edit lane is lock-free, while its
//! SPSC `processor_reports` lane is wait-free). The queue is the record; nothing
//! else is. It is
//! deliberately *not* a coalescing slot table like the host→plugin gesture queue
//! in `vst3_host`: order is the payload here, because a gesture boundary only
//! means anything relative to the values between it and its partner.
//!
//! Seam vocabulary rather than a CLAP one. VST3 raises the same three facts
//! through `IComponentHandler::beginEdit` / `performEdit` / `endEdit`, and its
//! backend fills the same queue.

mod event;
mod pairing;
mod queue;
mod rings;
mod signals;

pub use event::{PluginParameterEvent, PluginParameterEventKind, PARAMETER_EVENT_CAPACITY};
pub use pairing::{is_empty_batch, pair_gestures, PairedParameterEvents};
pub use queue::{PluginParameterEventQueue, ProcessorReportProducer};
pub use signals::{
    signal_pending_parameter_flush, take_pending_parameter_events_signal,
    take_pending_parameter_flush_signal,
};

#[cfg(test)]
mod tests;
