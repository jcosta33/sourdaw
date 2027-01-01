//! Push path for the parameter edits a plugin makes on its own.
//!
//! A user riding a knob inside a plugin's editor changes the plugin and tells
//! this host nothing unless the host reads the events the plugin emits. Both
//! formats emit them from the audio path — CLAP inside `process()`, VST3 from a
//! component-handler callback that may land there — so the backend writes them
//! into a preallocated wait-free queue and this thread drains it.
//!
//! ## Why this one polls when every other watcher blocks
//!
//! The latency and host-request watchers block in `recv()` because the callback
//! that wakes them runs on the plugin's main thread, where allocating a `String`
//! and sending on a channel is allowed. This one has no such callback: the
//! events arrive on the audio thread, which may not allocate, lock, or make a
//! syscall — so it cannot send, and nothing else knows an event happened.
//!
//! What it can do is set one process-global flag, and that is exactly what the
//! capture site does. This thread wakes on a short timer, reads that flag, and
//! goes straight back to sleep when it is clear: an idle session costs one
//! relaxed atomic load per tick and touches no lock at all. Only a tick that
//! finds the flag raised takes the instance map.
//!
//! ## What it does not take
//!
//! The drain never takes the `SharedHostedPlugin` control seam. That seam can
//! wait on the audio thread, and the audio thread bypasses a plugin whose lock
//! is held — so a drain that took it would trade a knob's UI latency for a
//! dropout. The queue is reached through an `Arc` cloned off the runtime once at
//! load, and draining it is wait-free on both sides.
//!
//! ## Why the flush answer lives here too
//!
//! CLAP `request_flush` is thread-safe but cannot be called from the audio
//! thread. The backend records the request and raises a process-wide hint.
//! Active instances are served under the exclusive control seam. An inactive
//! CLAP instance is carried to the registered UI thread, with a bounded hop;
//! requests that cannot reach their owner remain pending for a later tick.
//!
//! ## And the tail, process-failure, and editor-resize answers
//!
//! `clap_host_tail.changed` is annotated `[audio-thread]`, and a plugin that
//! fails a `process()` call fails it on that thread by definition. Both are
//! therefore in the same position as the flush: no channel, no allocation,
//! nothing but a flag and a process-wide hint. This thread is already the one
//! that wakes on those hints, so it reads them too and hands each to the module
//! that owns what it means — [`crate::host::tail_watcher`] and
//! [`crate::host::process_refusal_reporter`]. A second thread on a second timer
//! would cost a wake per frame to answer an ask that arrives once in a session.
//!
//! `gui.request_resize` is `[thread-safe]` and so sits in that same position:
//! recorded as a size slot plus this thread's hint, with the tick handing the
//! apply leg to
//! [`crate::host::plugin_host_requests::apply_pending_editor_resizes`]. That
//! leg takes the control seam, under the same refuse-rather-than-wait rule the
//! flush answer already follows, so a busy instance defers to the next tick
//! rather than parking the feed.

use crate::state::EnginePluginInstanceData;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

mod drain;
mod dto;
mod flush;
#[cfg(test)]
mod tests;

pub use drain::start;
pub use dto::{
    parameter_events_payload, PluginParameterEventDto, PluginParameterEventKindDto,
    PluginParameterEvents, PLUGIN_PARAMETER_EVENTS_EVENT,
};

type EnginePlugins = Arc<Mutex<HashMap<String, EnginePluginInstanceData>>>;
