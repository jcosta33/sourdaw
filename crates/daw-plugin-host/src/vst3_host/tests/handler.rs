use crate::parameter_events::{PluginParameterEvent, PARAMETER_EVENT_CAPACITY};
use crate::traits::PluginHostRequest;
use crate::vst3_host::tests::support::{
    context_with_request_log, drained, handler2, observed_events,
};
use crate::vst3_host::{Vst3ComponentHandler, Vst3HostContext, Vst3HostState};
use std::collections::HashSet;
use vst3::Steinberg::Vst::{IComponentHandler2Trait, IComponentHandlerTrait};
use vst3::Steinberg::{kInvalidArgument, kNotImplemented, kResultOk};

#[test]
fn concurrent_handler_edits_from_multiple_threads_never_lose_or_corrupt_events() {
    use std::sync::{Arc, Barrier};

    const THREADS: usize = 2;
    const EDITS_PER_THREAD: usize = 400;
    const TOTAL_EDITS: usize = THREADS * EDITS_PER_THREAD;

    let state = Arc::new(Vst3HostState::default());
    let barrier = Arc::new(Barrier::new(THREADS));
    let mut handles = vec![];

    for t in 0..THREADS {
        let h = Vst3ComponentHandler::new(Arc::clone(&state));
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            for i in 0..EDITS_PER_THREAD {
                let param_id = (t as u32) * 1000 + (i as u32);
                let val = f64::from(i as u32);
                // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and
                // `performEdit` takes plain values.
                let res = unsafe { h.performEdit(param_id, val) };
                assert_eq!(res, kResultOk);
            }
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    let mut events = Vec::new();
    state.parameter_event_queue().drain(&mut events);
    let dropped = state.parameter_event_queue().take_dropped();

    assert_eq!(events.len() + dropped as usize, TOTAL_EDITS);
    assert_eq!(events.len(), PARAMETER_EVENT_CAPACITY);

    let mut pairs = HashSet::new();
    for ev in &events {
        assert!(pairs.insert((ev.param_id, ev.value.to_bits())));
    }
    assert_eq!(pairs.len(), events.len());

    for t in 0..THREADS {
        let seq: Vec<u32> = events
            .iter()
            .filter(|ev| ev.param_id / 1000 == t as u32)
            .map(|ev| {
                let idx = ev.param_id % 1000;
                assert_eq!(ev.value.to_bits(), f64::from(idx).to_bits());
                idx
            })
            .collect();
        assert!(seq.windows(2).all(|w| w[0] < w[1]));
    }
}

#[test]
fn concurrent_handler_gestures_preserve_per_thread_order_and_brackets() {
    use std::sync::{Arc, Barrier};

    const THREADS: usize = 2;
    const GESTURES_PER_THREAD: usize = 40;
    const EVENTS_PER_GESTURE: usize = 5;
    const TOTAL_EVENTS: usize = THREADS * GESTURES_PER_THREAD * EVENTS_PER_GESTURE;

    let state = Arc::new(Vst3HostState::default());
    let barrier = Arc::new(Barrier::new(THREADS));
    let mut handles = vec![];

    for t in 0..THREADS {
        let h = Vst3ComponentHandler::new(Arc::clone(&state));
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            for g in 0..GESTURES_PER_THREAD {
                let id = (t as u32) * 100 + (g as u32);
                // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `beginEdit` takes a plain value.
                let begin_res = unsafe { h.beginEdit(id) };
                assert_eq!(begin_res, kResultOk);
                // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `performEdit` takes plain values.
                let p1 = unsafe { h.performEdit(id, 0.1) };
                assert_eq!(p1, kResultOk);
                // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `performEdit` takes plain values.
                let p2 = unsafe { h.performEdit(id, 0.5) };
                assert_eq!(p2, kResultOk);
                // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `performEdit` takes plain values.
                let p3 = unsafe { h.performEdit(id, 0.9) };
                assert_eq!(p3, kResultOk);
                // SAFETY: `h` is a live `Vst3ComponentHandler` wrapper and `endEdit` takes a plain value.
                let end_res = unsafe { h.endEdit(id) };
                assert_eq!(end_res, kResultOk);
            }
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    let mut events = Vec::new();
    state.parameter_event_queue().drain(&mut events);
    assert_eq!(state.parameter_event_queue().take_dropped(), 0);
    assert_eq!(events.len(), TOTAL_EVENTS);

    for t in 0..THREADS {
        let actual: Vec<PluginParameterEvent> = events
            .iter()
            .copied()
            .filter(|ev| ev.param_id / 100 == t as u32)
            .collect();
        let mut expected = Vec::with_capacity(GESTURES_PER_THREAD * EVENTS_PER_GESTURE);
        for g in 0..GESTURES_PER_THREAD {
            let id = (t as u32) * 100 + (g as u32);
            expected.push(PluginParameterEvent::gesture_begin(id).from_editor());
            expected.push(PluginParameterEvent::value(id, 0.1).from_editor());
            expected.push(PluginParameterEvent::value(id, 0.5).from_editor());
            expected.push(PluginParameterEvent::value(id, 0.9).from_editor());
            expected.push(PluginParameterEvent::gesture_end(id).from_editor());
        }
        assert_eq!(actual, expected);
    }
}

#[test]
fn a_non_finite_edit_is_refused_rather_than_queued() {
    let handler_state = std::sync::Arc::new(Vst3HostState::default());
    let handler = Vst3ComponentHandler::new(std::sync::Arc::clone(&handler_state));

    // SAFETY: `handler` is a live local; `performEdit` takes plain values.
    let refusal = unsafe { handler.performEdit(1, f64::NAN) };

    assert_eq!(refusal, kInvalidArgument);
    assert!(drained(&handler_state).is_empty());
}

/// AC-003 for VST3, through the entry point the plugin actually calls.
///
/// The ride test above drives `record_gesture_*` directly, which the plugin
/// never touches — so reverting `beginEdit`/`endEdit` to the bare
/// `kResultOk` they used to be leaves it passing. This one goes through the
/// COM handler, and that mutation empties it.
#[test]
fn the_handlers_edit_brackets_reach_the_host_as_gesture_boundaries() {
    let handler_state = std::sync::Arc::new(Vst3HostState::default());
    let handler = Vst3ComponentHandler::new(std::sync::Arc::clone(&handler_state));

    // SAFETY: `handler` is a live local; `beginEdit` takes a plain value.
    let begun = unsafe { handler.beginEdit(4) };
    assert_eq!(begun, kResultOk);
    // SAFETY: `handler` is a live local; `performEdit` takes plain values.
    let performed = unsafe { handler.performEdit(4, 0.6) };
    assert_eq!(performed, kResultOk);
    // SAFETY: `handler` is a live local; `endEdit` takes a plain value.
    let ended = unsafe { handler.endEdit(4) };
    assert_eq!(ended, kResultOk);

    assert_eq!(
        observed_events(&handler_state),
        vec![
            PluginParameterEvent::gesture_begin(4).from_editor(),
            PluginParameterEvent::value(4, 0.6).from_editor(),
            PluginParameterEvent::gesture_end(4).from_editor(),
        ]
    );
}

/// #2913: the handler the controller holds exposed no
/// `IComponentHandler2`, so a plugin's `setDirty` — the edit its own
/// editor made — never reached the project's dirty mark, and
/// close-without-save lost the edit. The ask must reach the control path
/// exactly as the CLAP `mark_dirty` callback's does.
#[test]
fn a_plugins_set_dirty_reaches_the_control_path_as_a_state_dirty_request() {
    let (context, requests) = context_with_request_log();
    let handler2 = handler2(&context);

    assert!(!context.state.take_state_dirty(), "flag starts clear");
    // SAFETY: `handler2` holds a live reference to the context's handler.
    assert_eq!(unsafe { handler2.setDirty(1) }, kResultOk);

    assert_eq!(
        requests.lock().expect("request log").as_slice(),
        [PluginHostRequest::StateDirty],
        "the control path is woken for exactly this ask"
    );
    assert!(context.state.take_state_dirty(), "the edit is recorded");
    assert!(
        !context.state.take_state_dirty(),
        "taking the flag clears it, so one edit marks the project dirty once"
    );

    // Clearing must re-arm rather than disarm, or only a session's first
    // plugin edit would ever reach the project.
    // SAFETY: `handler2` holds a live reference to the context's handler.
    assert_eq!(unsafe { handler2.setDirty(1) }, kResultOk);
    assert!(
        context.state.take_state_dirty(),
        "an edit made after the last one was consumed is recorded in its turn"
    );
}

/// `setDirty(false)` says the plugin is no longer dirty — not that an edit
/// happened. The seam is one-way, like CLAP's `mark_dirty`, which has no
/// inverse: the project's dirty state aggregates every edit the session
/// made, and one plugin's "clean" cannot unmark the others' unsaved work.
#[test]
fn a_clean_report_neither_wakes_nor_flags() {
    let (context, requests) = context_with_request_log();
    let handler2 = handler2(&context);

    // SAFETY: `handler2` holds a live reference to the context's handler.
    assert_eq!(unsafe { handler2.setDirty(0) }, kResultOk);

    assert!(requests.lock().expect("request log").is_empty());
    assert!(!context.state.take_state_dirty());
}

/// The flag is the record and the wake is a nudge, so a plugin whose
/// instance never got a wake must still have its edit recorded.
#[test]
fn a_set_dirty_is_recorded_with_no_wake_installed() {
    let context = Vst3HostContext::new();
    let handler2 = handler2(&context);

    // SAFETY: `handler2` holds a live reference to the context's handler.
    assert_eq!(unsafe { handler2.setDirty(1) }, kResultOk);

    assert!(context.state.take_state_dirty());
}

/// The rest of `IComponentHandler2` names services this host does not
/// offer. `kNotImplemented` is the SDK's answer for a method a host does
/// not serve, and none of them may record anything: a flag no control path
/// drains is a leak that reads like an implemented callback.
#[test]
fn the_unimplemented_handler2_methods_answer_not_implemented_and_record_nothing() {
    let (context, requests) = context_with_request_log();
    let handler2 = handler2(&context);

    // SAFETY: `handler2` is live; `requestOpenEditor` ignores its name argument.
    let open = unsafe { handler2.requestOpenEditor(std::ptr::null()) };
    assert_eq!(open, kNotImplemented);
    // SAFETY: `handler2` is live; `startGroupEdit` takes no arguments.
    let start = unsafe { handler2.startGroupEdit() };
    assert_eq!(start, kNotImplemented);
    // SAFETY: `handler2` is live; `finishGroupEdit` takes no arguments.
    let finish = unsafe { handler2.finishGroupEdit() };
    assert_eq!(finish, kNotImplemented);

    assert!(requests.lock().expect("request log").is_empty());
    assert!(!context.state.take_state_dirty());
}
