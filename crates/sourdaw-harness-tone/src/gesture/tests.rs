use super::*;
use crate::descriptor::{GESTURE_PLUGIN_ID, PLUGIN_ID, STATE_PLUGIN_ID};
use crate::factory::FACTORY;
use clap_sys::audio_buffer::clap_audio_buffer;
use clap_sys::events::clap_input_events;
use clap_sys::process::{clap_process, CLAP_PROCESS_CONTINUE};
use clap_sys::version::CLAP_VERSION;
use std::cell::RefCell;

#[derive(Debug, PartialEq)]
enum Observed {
    Begin,
    Value(f64),
    End,
}

#[derive(Default)]
struct Sink {
    events: Vec<Observed>,
    accept: usize,
    producer: Option<*const Gesture>,
}

impl Sink {
    fn new(accept: usize) -> Self {
        Self {
            accept,
            ..Self::default()
        }
    }
}

unsafe extern "C" fn push(
    output: *const clap_output_events,
    event: *const clap_event_header,
) -> bool {
    // SAFETY: the test supplies its live output descriptor.
    let context = unsafe { (*output).ctx };
    // SAFETY: the callback exclusively borrows its test-owned sink.
    let sink = unsafe { &mut *context.cast::<Sink>() };
    if sink.accept == 0 {
        return false;
    }
    // SAFETY: the real plugin supplies a live event during this synchronous callback.
    let header = unsafe { &*event };
    assert_eq!(header.space_id, CLAP_CORE_EVENT_SPACE_ID);
    assert_eq!(header.time, 0);
    assert_eq!(header.flags, CLAP_EVENT_IS_LIVE);
    let observed = match header.type_ {
        CLAP_EVENT_PARAM_VALUE => {
            assert_eq!(header.size as usize, size_of::<clap_event_param_value>());
            // SAFETY: the output ABI identifies a full parameter value event.
            let value = unsafe { &*event.cast::<clap_event_param_value>() };
            assert_eq!(value.param_id, 0);
            assert_eq!(
                (value.note_id, value.port_index, value.channel, value.key),
                (-1, -1, -1, -1)
            );
            Observed::Value(value.value)
        }
        CLAP_EVENT_PARAM_GESTURE_BEGIN | CLAP_EVENT_PARAM_GESTURE_END => {
            assert_eq!(header.size as usize, size_of::<clap_event_param_gesture>());
            // SAFETY: the output ABI identifies a full parameter gesture event.
            let param_id = unsafe { (*event.cast::<clap_event_param_gesture>()).param_id };
            assert_eq!(param_id, 0);
            if header.type_ == CLAP_EVENT_PARAM_GESTURE_BEGIN {
                Observed::Begin
            } else {
                Observed::End
            }
        }
        other => {
            assert_eq!(other, CLAP_EVENT_PARAM_GESTURE_END);
            Observed::End
        }
    };
    if let Some(producer) = sink.producer.take() {
        // SAFETY: this test keeps the producer alive through the synchronous output callback.
        unsafe { &*producer }.motion(0.75);
    }
    sink.events.push(observed);
    sink.accept -= 1;
    true
}

#[derive(Default)]
struct HostState {
    requests: Cell<usize>,
    callbacks: AtomicUsize,
    calls: RefCell<Vec<String>>,
    allow_fd: Cell<bool>,
    allow_timer: Cell<bool>,
    next_timer: Cell<u32>,
}

unsafe fn host_state<'a>(host: *const clap_host) -> &'a HostState {
    // SAFETY: the test host remains boxed for every plugin callback.
    let data = unsafe { (*host).host_data };
    // SAFETY: `host_data` names this fixture's live state.
    unsafe { &*data.cast::<HostState>() }
}

unsafe extern "C" fn request(host: *const clap_host) {
    // SAFETY: this callback receives the boxed test host.
    let state = unsafe { host_state(host) };
    state.requests.set(state.requests.get() + 1);
}

unsafe extern "C" fn request_callback(host: *const clap_host) {
    // SAFETY: this callback receives the boxed test host.
    unsafe { host_state(host) }
        .callbacks
        .fetch_add(1, Ordering::Relaxed);
}

unsafe extern "C" fn register_fd(host: *const clap_host, fd: i32, flags: u32) -> bool {
    // SAFETY: this callback receives the boxed test host.
    let state = unsafe { host_state(host) };
    assert_eq!(flags, CLAP_POSIX_FD_READ);
    state.calls.borrow_mut().push(format!("fd+{fd}"));
    state.allow_fd.get()
}

unsafe extern "C" fn unregister_fd(host: *const clap_host, fd: i32) -> bool {
    // SAFETY: this callback receives the boxed test host.
    unsafe { host_state(host) }
        .calls
        .borrow_mut()
        .push(format!("fd-{fd}"));
    true
}

unsafe extern "C" fn register_timer(host: *const clap_host, period: u32, id: *mut u32) -> bool {
    // SAFETY: this callback receives the boxed test host.
    let state = unsafe { host_state(host) };
    assert_eq!(period, 30);
    state.calls.borrow_mut().push("timer+".to_string());
    if !state.allow_timer.get() {
        return false;
    }
    let next = state.next_timer.get() + 1;
    state.next_timer.set(next);
    // SAFETY: the plugin provides a writable timer id out-parameter.
    unsafe { *id = next };
    true
}

unsafe extern "C" fn unregister_timer(host: *const clap_host, id: u32) -> bool {
    // SAFETY: this callback receives the boxed test host.
    unsafe { host_state(host) }
        .calls
        .borrow_mut()
        .push(format!("timer-{id}"));
    true
}

static PARAMS: clap_host_params = clap_host_params {
    rescan: None,
    clear: None,
    request_flush: Some(request),
};
static FDS: clap_host_posix_fd_support = clap_host_posix_fd_support {
    register_fd: Some(register_fd),
    modify_fd: None,
    unregister_fd: Some(unregister_fd),
};
static TIMERS: clap_host_timer_support = clap_host_timer_support {
    register_timer: Some(register_timer),
    unregister_timer: Some(unregister_timer),
};

unsafe extern "C" fn host_extension(
    _host: *const clap_host,
    id: *const std::ffi::c_char,
) -> *const c_void {
    // SAFETY: the plugin supplies a terminated extension identifier.
    let id = unsafe { CStr::from_ptr(id) };
    if id == CLAP_EXT_PARAMS {
        return (&raw const PARAMS).cast();
    }
    if id == CLAP_EXT_POSIX_FD_SUPPORT {
        return (&raw const FDS).cast();
    }
    if id == CLAP_EXT_TIMER_SUPPORT {
        return (&raw const TIMERS).cast();
    }
    ptr::null()
}

struct Plugin {
    raw: *const clap_plugin,
    state: Box<HostState>,
    _host: Box<clap_host>,
}

impl Plugin {
    fn new(id: &[u8]) -> Self {
        let state = Box::<HostState>::default();
        state.allow_fd.set(true);
        state.allow_timer.set(true);
        let host = Box::new(clap_host {
            clap_version: CLAP_VERSION,
            host_data: (&*state as *const HostState).cast_mut().cast(),
            name: c"Gesture test host".as_ptr(),
            vendor: c"Sourdaw".as_ptr(),
            url: ptr::null(),
            version: c"1".as_ptr(),
            get_extension: Some(host_extension),
            request_restart: None,
            request_process: None,
            request_callback: Some(request_callback),
        });
        // SAFETY: the static factory, boxed host and terminated plugin id remain live.
        let raw = unsafe { FACTORY.create_plugin.unwrap()(&FACTORY, &*host, id.as_ptr().cast()) };
        assert!(!raw.is_null());
        // SAFETY: the non-null factory result is a live plugin for this fixture.
        let callbacks = unsafe { &*raw };
        // SAFETY: initialization precedes every other lifecycle callback.
        assert!(unsafe { callbacks.init.unwrap()(raw) });
        Self {
            raw,
            state,
            _host: host,
        }
    }

    fn instance(&self) -> &crate::instance::Instance {
        // SAFETY: this fixture owns the live factory-created plugin.
        unsafe { instance_from_plugin(self.raw) }.unwrap()
    }

    fn on_main_thread(&self) {
        // SAFETY: the fixture retains its live factory-created plugin.
        let callbacks = unsafe { &*self.raw };
        // SAFETY: the host delivers the notification on its main thread.
        unsafe { callbacks.on_main_thread.unwrap()(self.raw) };
    }

    fn gesture(&self) -> &Gesture {
        self.instance().gesture.as_ref().unwrap()
    }

    fn flush(&self, sink: &mut Sink, input: *const clap_input_events) {
        let output = clap_output_events {
            ctx: (sink as *mut Sink).cast(),
            try_push: Some(push),
        };
        // SAFETY: all event descriptors and the plugin remain live for this synchronous call.
        unsafe { crate::params::PARAMS.flush.unwrap()(self.raw, input, &output) };
    }

    fn process(&self, sink: &mut Sink) {
        let output = clap_output_events {
            ctx: (sink as *mut Sink).cast(),
            try_push: Some(push),
        };
        let mut left = [0.0f32; 16];
        let mut right = [0.0f32; 16];
        let mut channels = [left.as_mut_ptr(), right.as_mut_ptr()];
        let mut audio = clap_audio_buffer {
            data32: channels.as_mut_ptr(),
            data64: ptr::null_mut(),
            channel_count: 2,
            latency: 0,
            constant_mask: 0,
        };
        let process = clap_process {
            steady_time: -1,
            frames_count: 16,
            transport: ptr::null(),
            audio_inputs: ptr::null(),
            audio_outputs: &mut audio,
            audio_inputs_count: 0,
            audio_outputs_count: 1,
            in_events: ptr::null(),
            out_events: &output,
        };
        // SAFETY: the owned instance is inactive and has no concurrent callbacks.
        assert!(unsafe { crate::plugin::activate(self.raw, 48_000.0, 1, 16) });
        // SAFETY: the host begins the processing lifecycle before process.
        assert!(unsafe { crate::plugin::start_processing(self.raw) });
        // SAFETY: the stereo buffers cover every frame, and the output event list is live.
        assert_eq!(
            unsafe { crate::plugin::process(self.raw, &process) },
            CLAP_PROCESS_CONTINUE
        );
        // SAFETY: process completed, so processing can stop.
        unsafe { crate::plugin::stop_processing(self.raw) };
        // SAFETY: processing has stopped before deactivation.
        unsafe { crate::plugin::deactivate(self.raw) };
        assert_eq!(left, right);
        assert!(left.iter().all(|sample| sample.is_finite()));
    }
}

impl Drop for Plugin {
    fn drop(&mut self) {
        // SAFETY: no callback survives this fixture's unique destruction.
        unsafe { crate::plugin::destroy(self.raw) };
    }
}

#[test]
fn process_and_inactive_flush_emit_once_and_rejection_keeps_value_at_front() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    assert!(gesture.begin(0.375));
    gesture.motion(0.625);
    gesture.finish();
    let mut sink = Sink::new(1);
    plugin.process(&mut sink);
    assert_eq!(sink.events, [Observed::Begin]);
    assert_eq!(plugin.instance().tone.level(), 0.25);
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    sink.accept = 1;
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.instance().tone.level(), 0.375);
    assert_eq!(sink.events, [Observed::Begin, Observed::Value(0.375)]);
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    sink.accept = usize::MAX;
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(
        sink.events,
        [
            Observed::Begin,
            Observed::Value(0.375),
            Observed::Value(0.625),
            Observed::Value(0.625),
            Observed::End
        ]
    );
    assert_eq!(plugin.instance().tone.level(), 0.625);
    plugin.process(&mut sink);
    assert_eq!(sink.events.len(), 5);
    assert_eq!(plugin.state.requests.get(), 0);
}

#[test]
fn saturated_queue_reserves_terminal_value_and_end_before_accepting_begin() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    assert!(gesture.begin(0.1));
    for step in 0..200 {
        gesture.motion(f64::from(step) / 200.0);
    }
    assert_eq!(gesture.remaining(), 2);
    gesture.finish();
    assert_eq!(gesture.remaining(), 0);
    assert!(!gesture.begin(0.9));
    let mut sink = Sink::new(0);
    plugin.flush(&mut sink, ptr::null());
    assert!(sink.events.is_empty());
    assert_eq!(plugin.instance().tone.level(), 0.25);
    sink.accept = usize::MAX;
    plugin.process(&mut sink);
    assert_eq!(sink.events.len(), CAPACITY);
    assert_eq!(sink.events.first(), Some(&Observed::Begin));
    assert_eq!(
        &sink.events[CAPACITY - 2..],
        [Observed::Value(0.995), Observed::End]
    );
    assert!(gesture.begin(0.9));
    gesture.finish();
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(
        &sink.events[CAPACITY..],
        [
            Observed::Begin,
            Observed::Value(0.9),
            Observed::Value(0.9),
            Observed::End
        ]
    );
}

unsafe extern "C" fn input_size(_events: *const clap_input_events) -> u32 {
    1
}
unsafe extern "C" fn input_get(
    events: *const clap_input_events,
    _index: u32,
) -> *const clap_event_header {
    // SAFETY: the test input context points to its live parameter event.
    unsafe { (*events).ctx.cast::<clap_event_header>() }
}

#[test]
fn host_input_never_echoes_inside_or_outside_an_editor_bracket_and_instances_are_isolated() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let sibling = Plugin::new(GESTURE_PLUGIN_ID);
    let value = clap_event_param_value {
        header: header(CLAP_EVENT_PARAM_VALUE, size_of::<clap_event_param_value>()),
        param_id: 0,
        cookie: ptr::null_mut(),
        note_id: -1,
        port_index: -1,
        channel: -1,
        key: -1,
        value: 0.8125,
    };
    let input = clap_input_events {
        ctx: (&value as *const clap_event_param_value).cast_mut().cast(),
        size: Some(input_size),
        get: Some(input_get),
    };
    let mut sink = Sink::new(usize::MAX);
    plugin.flush(&mut sink, &input);
    assert_eq!(plugin.instance().tone.level(), 0.8125);
    assert!(sink.events.is_empty());
    assert!(plugin.gesture().begin(0.375));
    plugin.flush(&mut sink, ptr::null());
    plugin.flush(&mut sink, &input);
    assert_eq!(plugin.instance().tone.level(), 0.8125);
    assert_eq!(sink.events, [Observed::Begin, Observed::Value(0.375)]);
    sibling.flush(&mut sink, ptr::null());
    assert_eq!(sibling.instance().tone.level(), 0.25);
    assert_eq!(sibling.state.requests.get(), 0);
    plugin.gesture().finish();
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(&sink.events[2..], [Observed::Value(0.375), Observed::End]);
    assert!(!sink.events.contains(&Observed::Value(0.8125)));
}

#[test]
fn setup_rolls_back_and_detached_refusal_retries_without_timer_or_fd() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    plugin.state.allow_fd.set(false);
    assert!(!gesture.attach(51));
    assert_eq!(*plugin.state.calls.borrow(), ["fd+51"]);
    plugin.state.allow_fd.set(true);
    plugin.state.allow_timer.set(false);
    assert!(!gesture.attach(52));
    assert_eq!(
        &plugin.state.calls.borrow()[1..],
        ["fd+52", "timer+", "fd-52"]
    );
    plugin.state.allow_timer.set(true);
    assert!(gesture.attach(53));
    assert!(gesture.begin(0.625));
    // SAFETY: main-thread close uses this live factory-created instance.
    unsafe { close(plugin.raw, false) };
    assert_eq!(gesture.fd.get(), None);
    assert_eq!(gesture.timer.get(), None);
    assert!(plugin
        .state
        .calls
        .borrow()
        .ends_with(&["fd-53".to_string(), "timer-1".to_string()]));
    let requests = plugin.state.requests.get();
    // SAFETY: both retired editor registrations must be inert after close.
    unsafe { on_fd(plugin.raw, 53, CLAP_POSIX_FD_READ) };
    // SAFETY: this timer was unregistered when the editor closed.
    unsafe { on_timer(plugin.raw, 1) };
    assert_eq!(plugin.state.requests.get(), requests);
    let mut sink = Sink::new(3);

    plugin.flush(&mut sink, ptr::null());

    assert_eq!(
        sink.events,
        [
            Observed::Begin,
            Observed::Value(0.625),
            Observed::Value(0.625)
        ]
    );
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    assert!(gesture.pending());
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    assert_eq!(sink.events.len(), 3);
    plugin.on_main_thread();
    assert_eq!(plugin.state.requests.get(), requests + 1);
    plugin.on_main_thread();
    assert_eq!(plugin.state.requests.get(), requests + 1);
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 2);
    plugin.on_main_thread();
    assert_eq!(plugin.state.requests.get(), requests + 2);
    sink.accept = usize::MAX;
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(sink.events.last(), Some(&Observed::End));
    assert_eq!(sink.events.len(), 4);
    plugin.on_main_thread();
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.state.requests.get(), requests + 2);
    assert_eq!(sink.events.len(), 4);
    assert_eq!(gesture.fd.get(), None);
    assert_eq!(gesture.timer.get(), None);
}

#[test]
fn reopening_suppresses_old_callback_and_preserves_both_brackets() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    assert!(gesture.attach(53));
    assert!(gesture.begin(0.625));
    // SAFETY: close queues one terminal pair on the live main-thread instance.
    unsafe { close(plugin.raw, false) };
    let mut sink = Sink::new(0);
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    assert!(gesture.attach(54));
    assert!(gesture.begin(0.875));
    let requests = plugin.state.requests.get();
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);

    plugin.on_main_thread();

    assert_eq!(plugin.state.requests.get(), requests);
    assert!(sink.events.is_empty());
    // SAFETY: old editor notifications cannot access the new editor registrations.
    unsafe { on_fd(plugin.raw, 53, CLAP_POSIX_FD_READ) };
    // SAFETY: the old timer id has been retired.
    unsafe { on_timer(plugin.raw, 1) };
    assert_eq!(plugin.state.requests.get(), requests);
    // SAFETY: close the second drag and then repeat the close to test idempotence.
    unsafe { close(plugin.raw, false) };
    // SAFETY: repeating close must not add a second end.
    unsafe { close(plugin.raw, false) };
    sink.accept = usize::MAX;
    plugin.process(&mut sink);
    assert_eq!(
        sink.events,
        [
            Observed::Begin,
            Observed::Value(0.625),
            Observed::Value(0.625),
            Observed::End,
            Observed::Begin,
            Observed::Value(0.875),
            Observed::Value(0.875),
            Observed::End
        ]
    );
}

#[test]
fn destruction_retires_pending_output_and_callback_without_host_resurrection() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    assert!(gesture.attach(61));
    assert!(gesture.begin(0.5));
    // SAFETY: normal close leaves the rejected output available for retry.
    unsafe { close(plugin.raw, false) };
    let mut sink = Sink::new(0);
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    let requests = plugin.state.requests.get();
    // SAFETY: retire without freeing so the test can inspect stale callback effects.
    unsafe { close(plugin.raw, true) };

    plugin.on_main_thread();
    sink.accept = usize::MAX;
    plugin.flush(&mut sink, ptr::null());

    assert_eq!(plugin.state.requests.get(), requests);
    assert_eq!(plugin.state.callbacks.load(Ordering::Relaxed), 1);
    assert!(sink.events.is_empty());
    assert!(!gesture.pending());
    assert!(!gesture.begin(0.875));
    assert!(!gesture.attach(62));
    assert_eq!(gesture.fd.get(), None);
    assert_eq!(gesture.timer.get(), None);
}

#[test]
fn a_sibling_flush_cannot_drain_another_instances_pending_bracket() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let sibling = Plugin::new(GESTURE_PLUGIN_ID);
    assert!(plugin.gesture().begin(0.375));
    plugin.gesture().finish();
    let mut sink = Sink::new(usize::MAX);

    sibling.flush(&mut sink, ptr::null());

    assert!(sink.events.is_empty());
    assert_eq!(sibling.instance().tone.level(), 0.25);
    assert!(plugin.gesture().pending());
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(
        sink.events,
        [
            Observed::Begin,
            Observed::Value(0.375),
            Observed::Value(0.375),
            Observed::End
        ]
    );
}

#[test]
fn idle_expose_uses_host_level_while_queued_and_live_gestures_keep_their_preview() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    let tone = &plugin.instance().tone;
    tone.set_level(0.8125);
    assert_eq!(gesture.display_level(tone), 0.8125);
    assert!(gesture.begin(0.375));
    assert_eq!(gesture.display_level(tone), 0.375);
    let mut sink = Sink::new(usize::MAX);
    plugin.flush(&mut sink, ptr::null());
    tone.set_level(0.875);
    assert_eq!(gesture.display_level(tone), 0.375);
    gesture.finish();
    assert_eq!(gesture.display_level(tone), 0.375);
    plugin.flush(&mut sink, ptr::null());
    tone.set_level(0.625);
    assert_eq!(gesture.display_level(tone), 0.625);
}

#[test]
fn original_and_state_instances_have_no_editor_output_or_run_loop_extensions() {
    for id in [PLUGIN_ID, STATE_PLUGIN_ID] {
        let plugin = Plugin::new(id);
        assert!(plugin.instance().gesture.is_none());
        let mut sink = Sink::new(usize::MAX);
        plugin.flush(&mut sink, ptr::null());
        plugin.process(&mut sink);
        assert!(sink.events.is_empty());
        for id in [CLAP_EXT_POSIX_FD_SUPPORT, CLAP_EXT_TIMER_SUPPORT] {
            // SAFETY: the static extension id and plugin are live.
            assert!(unsafe { crate::plugin::get_extension(plugin.raw, id.as_ptr()) }.is_null());
        }
    }
}

#[test]
fn a_drain_stops_at_its_entry_frontier_when_output_admits_more_ui_work() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let gesture = plugin.gesture();
    assert!(gesture.begin(0.375));
    let mut sink = Sink {
        events: Vec::new(),
        accept: usize::MAX,
        producer: Some(gesture as *const Gesture),
    };

    plugin.flush(&mut sink, ptr::null());

    assert_eq!(sink.events, [Observed::Begin, Observed::Value(0.375)]);
    assert_eq!(plugin.instance().tone.level(), 0.375);
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(sink.events.last(), Some(&Observed::Value(0.75)));
    assert_eq!(plugin.instance().tone.level(), 0.75);
    gesture.finish();
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(&sink.events[3..], [Observed::Value(0.75), Observed::End]);
}

#[test]
fn a_rejected_terminal_end_remains_pending_and_close_cannot_duplicate_it() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    assert!(plugin.gesture().attach(72));
    assert!(plugin.gesture().begin(0.5));
    // SAFETY: the current registered fd wakes a live main-thread instance.
    unsafe { on_fd(plugin.raw, 72, CLAP_POSIX_FD_READ) };
    assert_eq!(plugin.state.requests.get(), 1);
    // SAFETY: close publishes a terminal value and end before requesting a flush.
    unsafe { close(plugin.raw, false) };
    assert_eq!(plugin.state.requests.get(), 2);
    let mut sink = Sink::new(3);

    plugin.flush(&mut sink, ptr::null());

    assert_eq!(
        sink.events,
        [Observed::Begin, Observed::Value(0.5), Observed::Value(0.5)]
    );
    assert!(plugin.gesture().pending());
    // SAFETY: repeated close must not duplicate the already queued end.
    unsafe { close(plugin.raw, false) };
    sink.accept = usize::MAX;
    plugin.process(&mut sink);
    assert_eq!(sink.events.last(), Some(&Observed::End));
    assert_eq!(sink.events.len(), 4);
    plugin.flush(&mut sink, ptr::null());
    assert_eq!(sink.events.len(), 4);
}

#[test]
fn setup_without_a_host_and_invalid_fd_are_clean_refusals() {
    let no_host = Gesture::new(ptr::null());
    assert!(!no_host.attach(20));
    assert_eq!(no_host.fd.get(), None);
    assert_eq!(no_host.timer.get(), None);
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    assert!(!plugin.gesture().attach(-1));
    assert!(plugin.state.calls.borrow().is_empty());
}

#[test]
fn editor_setup_refuses_a_host_without_the_independent_callback_capability() {
    let plugin = Plugin::new(GESTURE_PLUGIN_ID);
    let host = clap_host {
        request_callback: None,
        ..*plugin._host
    };
    let gesture = Gesture::new(&host);

    assert!(!gesture.attach(81));

    assert!(plugin.state.calls.borrow().is_empty());
    assert_eq!(gesture.fd.get(), None);
    assert_eq!(gesture.timer.get(), None);
}
