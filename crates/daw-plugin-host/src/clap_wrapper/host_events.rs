//! CLAP parameter event lists: host writes in, plugin edits out.

use crate::parameter_events::PluginParameterEvent;
use crate::parameter_events::PluginParameterEventKind;
use crate::parameter_events::PluginParameterEventQueue;
use crate::traits::HostParameterUpdate;
use clap_sys::events::clap_event_header;
use clap_sys::events::clap_event_param_gesture;
use clap_sys::events::clap_event_param_value;
use clap_sys::events::clap_input_events;
use clap_sys::events::clap_output_events;
use clap_sys::events::CLAP_CORE_EVENT_SPACE_ID;
use clap_sys::events::CLAP_EVENT_PARAM_GESTURE_BEGIN;
use clap_sys::events::CLAP_EVENT_PARAM_GESTURE_END;
use clap_sys::events::CLAP_EVENT_PARAM_VALUE;
use std::cell::Cell;
use std::ffi::c_void;
use std::mem;
use std::ptr;

/// Maximum parameter events processed per audio block. Extra pending values remain host-side.
pub(super) const MAX_PARAMETER_EVENTS: usize = 64;

/// Empty input events list (no MIDI/parameter events for now).
pub(super) static EMPTY_INPUT_EVENTS: clap_input_events = clap_input_events {
    ctx: ptr::null_mut(),
    size: Some(empty_events_size),
    get: Some(empty_events_get),
};

pub(super) unsafe extern "C" fn empty_events_size(_list: *const clap_input_events) -> u32 {
    0
}

pub(super) unsafe extern "C" fn empty_events_get(
    _list: *const clap_input_events,
    _index: u32,
) -> *const clap_event_header {
    ptr::null()
}

// ── Plugin → host output events ─────────────────────────────────────────

/// Build the output list for a call that hands the plugin no parameter values,
/// so that every event it emits is its own.
///
/// The list is a two-field struct built on the caller's stack, and its `ctx` is
/// the queue's address — an `Arc` allocation made at load, whose address never
/// moves. Nothing here allocates.
///
/// # Safety
/// The returned list borrows `queue`, and the plugin may only write through it
/// during the `flush` call it is handed to. The caller passes it by reference
/// into one call and drops it there.
pub(super) fn capture_output_events(queue: &PluginParameterEventQueue) -> clap_output_events {
    clap_output_events {
        ctx: queue as *const PluginParameterEventQueue as *mut c_void,
        try_push: Some(output_events_try_push),
    }
}

/// Take one event the plugin produced. **Called on the audio thread inside
/// `process()`, so every line of it is real-time critical.**
///
/// Why each step is safe there:
///
/// * the header read is a plain load through a pointer the plugin owns for the
///   duration of the call;
/// * the type and size checks are branches;
/// * the push is [`PluginParameterEventQueue::push`], which is wait-free by
///   construction — bounded atomics into memory allocated at load, and no
///   allocation, lock, syscall or division;
/// * nothing logs. `eprintln!` locks stderr and makes a write syscall, which is
///   why an event this host does not model is dropped in silence rather than
///   reported from here.
///
/// An event the host does not model is absorbed and answered `true`: this host
/// has no note-output or MIDI-output path, and telling a plugin its note-end
/// could not be pushed would have it retry an event nothing will ever take. An
/// event the host *does* model and cannot store is answered `false`, which CLAP
/// defines and which lets a plugin re-send on its next block.
pub(super) unsafe extern "C" fn output_events_try_push(
    list: *const clap_output_events,
    event: *const clap_event_header,
) -> bool {
    if list.is_null() || event.is_null() {
        return false;
    }
    // SAFETY: `list` is non-null (checked above) and is the list
    // `capture_output_events` built, which the plugin may only use during the call.
    let queue = unsafe { (*list).ctx } as *const PluginParameterEventQueue;
    if queue.is_null() {
        return true;
    }

    // SAFETY: `ctx` is the address of the load-time `Arc` queue that
    // `capture_output_events` borrowed for this call, so it is live.
    let queue = unsafe { &*queue };
    // SAFETY: `event` is non-null (checked above) and CLAP requires it to point at a
    // live event header for the duration of `try_push`.
    let event = unsafe { &*event };
    // SAFETY: CLAP's output-list contract is that `event` heads an allocation of
    // `event.size` bytes, which is `capture_header`'s precondition.
    unsafe { capture_header(queue, event, &[]) }
}

/// The parameter values one `process` block hands the plugin, by raw parts.
///
/// Raw because the values live in the wrapper's own `parameter_scratch`, which
/// `process_audio_internal`'s `&mut self` forbids borrowing alongside it —
/// the same reason the input list's `EventListCtx` holds raw pointers.
#[derive(Clone, Copy)]
pub(super) struct BlockHostWrites {
    pub(super) events: *const clap_event_param_value,
    pub(super) count: usize,
    /// Which of the events resend a failed call's write, one bit per index.
    pub(super) resends: u64,
}

impl BlockHostWrites {
    /// A block that carries no host writes.
    pub(super) const NONE: Self = Self {
        events: ptr::null(),
        count: 0,
        resends: 0,
    };

    /// # Safety
    /// Unless `count` is zero, `events` must point at `count` initialised
    /// values that stay unmodified for `'a`.
    pub(super) unsafe fn as_slice<'a>(self) -> &'a [clap_event_param_value] {
        if self.count == 0 {
            return &[];
        }
        // SAFETY: non-empty, so this function's own contract holds for the parts.
        unsafe { std::slice::from_raw_parts(self.events, self.count) }
    }
}

/// One host write as the CLAP input event that carries it, at its offset.
pub(super) fn host_parameter_event(update: &HostParameterUpdate) -> clap_event_param_value {
    clap_event_param_value {
        header: clap_event_header {
            size: mem::size_of::<clap_event_param_value>() as u32,
            time: update.sample_offset,
            space_id: CLAP_CORE_EVENT_SPACE_ID,
            type_: CLAP_EVENT_PARAM_VALUE,
            flags: 0,
        },
        param_id: update.param_id,
        cookie: ptr::null_mut(),
        note_id: -1,
        port_index: -1,
        channel: -1,
        key: -1,
        value: update.value,
    }
}

/// The context a call that may carry host writes hands its capture list.
///
/// Lives on the caller's stack for the duration of one `flush` or `process`
/// call, like the input events it accompanies. Nothing here is allocated.
pub(super) struct HostWriteCapture<'a> {
    pub(super) queue: &'a PluginParameterEventQueue,
    /// The parameter values the host handed the plugin on this call: the one
    /// `set_parameter` writes, or a block's automation, or none. A
    /// `CLAP_EVENT_PARAM_VALUE` the plugin emits for one of these ids during
    /// this same call is the plugin repeating back what it was told, not an
    /// edit the user made.
    pub(super) written: &'a [clap_event_param_value],
    /// Which of `written` are for a parameter the plugin reported a value of
    /// its own for, one bit per index. A failed call's writes are held for a
    /// later block, all but these.
    pub(super) moved: Cell<u64>,
    /// The last value of its own the plugin reported for each parameter in
    /// `written`, at the index of that parameter's first write.
    pub(super) own: [Cell<Option<f64>>; MAX_PARAMETER_EVENTS],
}

const _: () = assert!(MAX_PARAMETER_EVENTS <= u64::BITS as usize);

impl HostWriteCapture<'_> {
    /// Note what `event` says of a written parameter, the latest report being
    /// the plugin's state. The last value written for it takes back any value
    /// of the plugin's own; an earlier one says nothing; any other is the
    /// plugin's own. **RT-safe.**
    pub(super) fn note_reported_value(&self, event: &PluginParameterEvent) {
        if !matches!(event.kind, PluginParameterEventKind::Value) {
            return;
        }
        // At single precision, as a plugin holding `f32` parameters echoes.
        let reported = event.value as f32;
        let mut first = None;
        let mut marks = 0;
        let mut repeats_a_write = false;
        let mut repeats_the_last = false;
        for (index, write) in self.written.iter().enumerate() {
            if write.param_id != event.param_id {
                continue;
            }
            first.get_or_insert(index);
            marks |= 1 << index;
            repeats_the_last = write.value as f32 == reported;
            repeats_a_write |= repeats_the_last;
        }
        let Some(first) = first else {
            return;
        };
        if repeats_the_last {
            self.moved.set(self.moved.get() & !marks);
            self.own[first].set(None);
        } else if !repeats_a_write {
            self.moved.set(self.moved.get() | marks);
            self.own[first].set(Some(event.value));
        }
    }

    /// Hand the host the plugin's own values, which the echo suppression
    /// dropped along with the echoes. For a failed call only: a successful one
    /// keeps every written parameter's report back. **RT-safe.**
    pub(super) fn forward_own_values(&self) {
        for (write, own) in self.written.iter().zip(&self.own) {
            if let Some(value) = own.get() {
                // A full queue counts the loss itself.
                self.queue
                    .push(PluginParameterEvent::value(write.param_id, value));
            }
        }
    }
}

/// An output list that notes which held writes' parameters the plugin reports a
/// value for, on the way to the list that captures the events.
pub(super) struct NotingHeldReports<'a> {
    pub(super) inner: clap_output_events,
    pub(super) held: &'a [HostParameterUpdate],
    /// One bit per index of `held`.
    pub(super) reported: Cell<u64>,
}

impl<'a> NotingHeldReports<'a> {
    pub(super) fn new(inner: clap_output_events, held: &'a [HostParameterUpdate]) -> Self {
        Self {
            inner,
            held,
            reported: Cell::new(0),
        }
    }

    /// The list to hand the plugin, valid while `self` stays where it is.
    pub(super) fn list(&mut self) -> clap_output_events {
        clap_output_events {
            ctx: self as *mut Self as *mut c_void,
            try_push: Some(noting_held_try_push),
        }
    }
}

/// Same real-time contract as [`output_events_try_push`].
pub(super) unsafe extern "C" fn noting_held_try_push(
    list: *const clap_output_events,
    event: *const clap_event_header,
) -> bool {
    if list.is_null() || event.is_null() {
        return false;
    }
    // SAFETY: `list` is non-null (checked above) and is the list
    // `NotingHeldReports::list` built for the current `flush` or `process` call.
    let noting = unsafe { (*list).ctx } as *const NotingHeldReports;
    if noting.is_null() {
        return true;
    }
    // SAFETY: `ctx` is the caller's stack `NotingHeldReports`, which outlives the
    // single call the list was handed to.
    let noting = unsafe { &*noting };
    // SAFETY: `event` is non-null (checked above) and CLAP requires it to point at a
    // live event header for the duration of `try_push`.
    let header = unsafe { &*event };
    if header.space_id == CLAP_CORE_EVENT_SPACE_ID {
        // SAFETY: CLAP's output-list contract is that `header` heads an
        // allocation of `header.size` bytes.
        if let Some(reported) = unsafe { read_output_event(header) } {
            if matches!(reported.kind, PluginParameterEventKind::Value) {
                for (index, write) in noting.held.iter().enumerate() {
                    if write.param_id == reported.param_id {
                        noting.reported.set(noting.reported.get() | 1 << index);
                    }
                }
            }
        }
    }
    let Some(try_push) = noting.inner.try_push else {
        return true;
    };
    // SAFETY: the inner list is one this host built for the same call, and
    // `event` is passed on as the plugin handed it over.
    unsafe { try_push(&noting.inner, event) }
}

/// Build the output list for a call that may hand the plugin **host-written**
/// parameter values — `set_parameter`'s `flush`, and every `process` block.
///
/// A plugin is free to echo an applied value straight back as an output event —
/// wrapper-generated plugins routinely do — and the ordinary capture list cannot
/// tell that echo from a user turning the same knob in the plugin's editor. Fed
/// to the renderer it would mark the project dirty on every automation point
/// played back, which is the same echo the VST3 half avoids by writing host
/// values through a queue the observers never see.
///
/// So each written parameter's value is dropped for the length of that one
/// call. Every other parameter still passes: a plugin whose macro moves three
/// dependent controls is reporting three real changes, and those are the events
/// this capture exists for. The suppression never outlives the call, because a
/// user edit of the same control on the next block is a real one.
///
/// # Accepted bound
/// A plugin that clamps, quantises or otherwise *corrects* a value it was
/// handed — by `set_parameter` or by a block's automation — reports that
/// correction on this same call, and it is dropped with the echo. The host's
/// recorded value is then the one it wrote until the plugin's next edit or a
/// parameter rescan re-reads the contract. Distinguishing a correction from an
/// echo needs a comparison the CLAP event carries no basis for — the plugin
/// reports the value, never whether it changed it. A failed `process` call is
/// the exception: a value matching none of the writes is forwarded once it has
/// returned (see [`HostWriteCapture::forward_own_values`]).
pub(super) fn capture_host_write_events(capture: &mut HostWriteCapture) -> clap_output_events {
    clap_output_events {
        ctx: capture as *mut HostWriteCapture as *mut c_void,
        try_push: Some(host_write_try_push),
    }
}

/// Take one event the plugin produced during a call that may carry host writes.
///
/// Same real-time contract as [`output_events_try_push`]: it runs on the audio
/// thread inside `process`, and on whatever thread called `set_parameter`.
pub(super) unsafe extern "C" fn host_write_try_push(
    list: *const clap_output_events,
    event: *const clap_event_header,
) -> bool {
    if list.is_null() || event.is_null() {
        return false;
    }
    // SAFETY: `list` is non-null (checked above) and is the list
    // `capture_host_write_events` built for the current `flush` or `process` call.
    let capture = unsafe { (*list).ctx } as *const HostWriteCapture;
    if capture.is_null() {
        return true;
    }

    // SAFETY: `ctx` is the caller's stack `HostWriteCapture`, which outlives the
    // single `flush` or `process` call the list was handed to.
    let capture = unsafe { &*capture };
    // SAFETY: `event` is non-null (checked above) and CLAP requires it to point at a
    // live event header for the duration of `try_push`.
    let event = unsafe { &*event };
    if event.space_id == CLAP_CORE_EVENT_SPACE_ID {
        // SAFETY: CLAP's output-list contract is that `event` heads an
        // allocation of `event.size` bytes.
        if let Some(reported) = unsafe { read_output_event(event) } {
            capture.note_reported_value(&reported);
        }
    }
    // SAFETY: CLAP's output-list contract is that `event` heads an allocation of
    // `event.size` bytes, which is `capture_header`'s precondition.
    unsafe { capture_header(capture.queue, event, capture.written) }
}

/// Decode one header and store it, unless it echoes one of the `written` values.
///
/// Shared by both capture lists so the two can never decode differently: the
/// only thing that separates them is which parameters, if any, are suppressed.
///
/// # Safety
/// `header` must point at a live `clap_event_header` whose `size` describes the
/// allocation it heads.
pub(super) unsafe fn capture_header(
    queue: &PluginParameterEventQueue,
    header: &clap_event_header,
    written: &[clap_event_param_value],
) -> bool {
    if header.space_id != CLAP_CORE_EVENT_SPACE_ID {
        return true;
    }

    // SAFETY: this function's own `# Safety` contract is `read_output_event`'s.
    let Some(captured) = (unsafe { read_output_event(header) }) else {
        return true;
    };

    // Absorbed rather than refused: the plugin did nothing wrong, and telling it
    // the push failed would have it re-send an event the host will drop again.
    if is_echo_of_host_write(&captured, written) {
        return true;
    }

    queue.push(captured)
}

/// Whether this event is the plugin repeating a value the host just wrote.
///
/// Only a value event can be an echo. A gesture boundary is the plugin
/// reporting that a user took hold of the control, which a host write never
/// produces and which must reach the host even for the written parameter.
///
/// A linear scan on the audio thread: `written` is at most
/// `MAX_PARAMETER_EVENTS` long, and nothing here allocates.
pub(super) fn is_echo_of_host_write(
    event: &PluginParameterEvent,
    written: &[clap_event_param_value],
) -> bool {
    matches!(event.kind, PluginParameterEventKind::Value)
        && written.iter().any(|value| value.param_id == event.param_id)
}

/// Read one core-space header as an event this host models, or `None`.
///
/// Split from the callback so the decoding — which event types are taken, and
/// the size check that makes each cast legal — is testable without a plugin, and
/// so the callback body stays short enough to read as real-time code.
///
/// # Safety
/// `header` must point at a live `clap_event_header` whose `size` describes the
/// allocation it heads, which is exactly the CLAP output-list contract.
pub(super) unsafe fn read_output_event(header: &clap_event_header) -> Option<PluginParameterEvent> {
    match header.type_ {
        CLAP_EVENT_PARAM_VALUE => {
            // A plugin that under-declares its own event's size is describing a
            // shorter allocation than the cast reads. Refuse rather than read
            // past it — the same failure the scanner refuses on parameter names.
            if (header.size as usize) < mem::size_of::<clap_event_param_value>() {
                return None;
            }
            // SAFETY: the header's type is PARAM_VALUE and its declared size covers a
            // `clap_event_param_value` (checked above), which begins with this header.
            let event =
                unsafe { &*(header as *const clap_event_header as *const clap_event_param_value) };
            // A non-finite value is refused, as VST3's `performEdit` and
            // `record_processor_output` refuse one: the renderer rejects a whole
            // batch that carries one, gesture ends with it.
            if !event.value.is_finite() {
                return None;
            }
            Some(PluginParameterEvent::value(event.param_id, event.value))
        }
        CLAP_EVENT_PARAM_GESTURE_BEGIN | CLAP_EVENT_PARAM_GESTURE_END => {
            if (header.size as usize) < mem::size_of::<clap_event_param_gesture>() {
                return None;
            }
            // SAFETY: the header's type is a gesture event and its declared size covers
            // a `clap_event_param_gesture` (checked above), which begins with this header.
            let event = unsafe {
                &*(header as *const clap_event_header as *const clap_event_param_gesture)
            };
            Some(if header.type_ == CLAP_EVENT_PARAM_GESTURE_BEGIN {
                PluginParameterEvent::gesture_begin(event.param_id)
            } else {
                PluginParameterEvent::gesture_end(event.param_id)
            })
        }
        _ => None,
    }
}

// ── Single-event input list for param flush ─────────────────────────────

/// Context for a single-event input list used during param flush.
pub(super) struct SingleEventCtx {
    pub(super) event: clap_event_param_value,
}

pub(super) unsafe extern "C" fn single_event_size(_list: *const clap_input_events) -> u32 {
    1
}

pub(super) unsafe extern "C" fn single_event_get(
    list: *const clap_input_events,
    _index: u32,
) -> *const clap_event_header {
    // SAFETY: the plugin calls `get` only on the list `set_parameter` handed to
    // `flush`, a live stack `clap_input_events` for the duration of that call.
    let ctx = unsafe { (*list).ctx } as *const SingleEventCtx;
    // SAFETY: that list's `ctx` is `set_parameter`'s stack `SingleEventCtx`, which
    // outlives the `flush` call.
    unsafe { &(*ctx).event.header as *const clap_event_header }
}
