//! Editor window resize, visibility and close callback tests.

use super::support::*;
use super::*;

/// CLAP marks `request_show`, `request_hide` and `closed`
/// `[thread-safe]` and `resize_hints_changed` `[thread-safe & !floating]`, so a
/// plugin may raise any of them from inside `process()`. The wake installed
/// here allocates the way the native host's does, so reaching it would
/// allocate on the calling thread.
#[test]
fn the_editor_window_callbacks_allocate_nothing_on_the_calling_thread() {
    let _guard = resize_signal_guard();
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);
    take_pending_editor_resize_signal();

    let before = crate::allocation_counter::allocation_count();
    for _ in 0..64 {
        // SAFETY: `host` is a live local descriptor whose `host_data` points
        // at a `state` that outlives each call.
        unsafe { host_gui_request_hide(&host as *const clap_host) };
        // SAFETY: as above.
        unsafe { host_gui_request_show(&host as *const clap_host) };
        // SAFETY: as above.
        unsafe { host_gui_resize_hints_changed(&host as *const clap_host) };
        // SAFETY: as above.
        unsafe { host_gui_closed(&host as *const clap_host, false) };
    }
    let allocations = crate::allocation_counter::allocation_count() - before;

    assert_eq!(
        allocations, 0,
        "the editor window callbacks allocated {allocations} times on the calling thread"
    );
    assert!(
        requests.lock().expect("request log").is_empty(),
        "the allocating channel wake is not reached"
    );
    assert!(
        take_pending_editor_resize_signal(),
        "the wait-free editor hint is the wake instead"
    );
    assert_eq!(
        state.take_editor_window_asks(),
        EditorWindowAsks {
            visibility: Some(EditorVisibility::Show),
            closed: Some(EditorClosed {
                was_destroyed: false
            }),
            resize_hints_changed: true,
        },
        "every ask is recorded, the newest visibility winning"
    );
}

/// One callback's wake must not be borrowed from another's, so each is
/// called alone against a cleared hint.
#[test]
fn each_editor_window_callback_raises_the_wake_on_its_own() {
    fn raises_the_hint(call: impl FnOnce()) -> bool {
        take_pending_editor_resize_signal();
        call();
        take_pending_editor_resize_signal()
    }

    let _guard = resize_signal_guard();
    let (state, _requests) = state_with_open_editor();
    let host = host_with_state(&state);
    let host_ptr = &host as *const clap_host;

    assert!(
        // SAFETY: `host` is a live local descriptor whose `host_data`
        // points at a `state` that outlives each call.
        raises_the_hint(|| {
            // SAFETY: as above.
            let _accepted = unsafe { host_gui_request_show(host_ptr) };
        }),
        "request_show did not raise the editor hint"
    );
    assert!(
        // SAFETY: as above.
        raises_the_hint(|| {
            // SAFETY: as above.
            let _accepted = unsafe { host_gui_request_hide(host_ptr) };
        }),
        "request_hide did not raise the editor hint"
    );
    assert!(
        // SAFETY: as above.
        raises_the_hint(|| unsafe { host_gui_closed(host_ptr, false) }),
        "closed did not raise the editor hint"
    );
    assert!(
        // SAFETY: as above.
        raises_the_hint(|| unsafe { host_gui_resize_hints_changed(host_ptr) }),
        "resize_hints_changed did not raise the editor hint"
    );
}

#[test]
fn a_show_or_hide_is_accepted_only_where_a_window_will_carry_it() {
    let _guard = resize_signal_guard();
    let (state, _requests) = state_with_open_editor();
    let host = host_with_state(&state);
    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    assert!(unsafe { host_gui_request_hide(&host as *const clap_host) });
    assert_eq!(
        state.take_editor_window_asks().visibility,
        Some(EditorVisibility::Hide)
    );

    state.set_editor_resize_available(false);
    // SAFETY: as above.
    assert!(!unsafe { host_gui_request_show(&host as *const clap_host) });
    assert!(state.take_editor_window_asks().is_empty());

    // An instance loaded before the engine ran has a window and no
    // host-request wake, and its editor drain still serves it.
    let dormant = HostCallbackState::default();
    dormant.set_editor_resize_available(true);
    let dormant_host = host_with_state(&dormant);
    // SAFETY: as above, for `dormant`.
    assert!(unsafe { host_gui_request_show(&dormant_host as *const clap_host) });
    assert_eq!(
        dormant.take_editor_window_asks().visibility,
        Some(EditorVisibility::Show)
    );
}

/// The CLAP GUI contract: with `was_destroyed` the host must acknowledge with `destroy`, so
/// a later report that the editor merely closed must not weaken it into a
/// hide on a view that is gone.
#[test]
fn a_destroyed_report_is_kept_over_a_later_closed_one() {
    let _guard = resize_signal_guard();
    let state = HostCallbackState::default();
    state.mark_editor_closed(true);
    state.mark_editor_closed(false);

    assert_eq!(
        state.take_editor_window_asks().closed,
        Some(EditorClosed {
            was_destroyed: true
        })
    );
    assert!(state.take_editor_window_asks().is_empty(), "taking clears");
}

#[test]
fn asks_about_a_previous_editor_are_discarded_before_the_next_opens() {
    let _guard = resize_signal_guard();
    let state = HostCallbackState::default();
    state.mark_editor_closed(true);
    state.mark_editor_resize_hints_changed();

    state.discard_editor_window_asks();

    assert!(state.take_editor_window_asks().is_empty());
}

/// A plugin thread that read the generation while one editor was open and
/// stored its `closed` only after the host had closed that editor and
/// opened the next — past the open's discard — reports about the old one.
#[test]
fn a_closed_report_made_against_a_replaced_editor_does_not_close_its_successor() {
    let _guard = resize_signal_guard();
    let state = HostCallbackState::default();
    state.set_editor_resize_available(true);
    let read_while_first_was_open = state.editor_generation.load(Ordering::Acquire);
    state.set_editor_resize_available(false);
    state.discard_editor_window_asks();
    state.set_editor_resize_available(true);

    state.record_editor_closed(read_while_first_was_open, true);

    assert_eq!(state.take_editor_window_asks().closed, None);

    state.mark_editor_closed(true);

    assert_eq!(
        state.take_editor_window_asks().closed,
        Some(EditorClosed {
            was_destroyed: true
        }),
        "a report made against the open editor still closes it"
    );
}

#[test]
fn the_editor_window_callbacks_tolerate_a_null_host_state() {
    let host = create_host_descriptor();
    // SAFETY: `host` is a live local descriptor with a null `host_data`.
    assert!(!unsafe { host_gui_request_show(&host as *const clap_host) });
    // SAFETY: as above.
    assert!(!unsafe { host_gui_request_hide(&host as *const clap_host) });
    // SAFETY: as above.
    unsafe { host_gui_closed(&host as *const clap_host, true) };
    // SAFETY: as above.
    unsafe { host_gui_resize_hints_changed(&host as *const clap_host) };
}

/// The dimensions the plugin asked for must survive to the drain thread
/// intact, and the hint — not a channel the calling thread cannot afford —
/// is what says they are waiting.
#[test]
fn a_resize_request_carries_its_dimensions_to_the_control_path() {
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);
    take_pending_editor_resize_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    let accepted = unsafe { host_gui_request_resize(&host as *const clap_host, 1024, 768) };

    assert!(accepted, "an applicable request is accepted");
    assert!(
        requests.lock().expect("request log").is_empty(),
        "the ask must not wake the allocating channel from a thread it may not allocate on"
    );
    assert!(
        take_pending_editor_resize_signal(),
        "the drain thread's wake is the process-wide hint, and nothing else raises it here"
    );
    assert_eq!(
        state.take_editor_resize(),
        Some((1024, 768)),
        "the size the plugin asked for reaches the drain thread unchanged"
    );
    assert_eq!(
        state.take_editor_resize(),
        None,
        "taking the size clears it, so one ask is applied once"
    );

    // Consumption must clear the slot, not disarm it: a plugin resizes its
    // editor repeatedly over one editor's life.
    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    let accepted_again =
        unsafe { host_gui_request_resize(&host as *const clap_host, 800, 600) };
    assert!(accepted_again);
    assert!(
        take_pending_editor_resize_signal(),
        "an ask made after the last one was consumed raises the hint in its turn"
    );
    assert_eq!(
        state.take_editor_resize(),
        Some((800, 600)),
        "and is recorded in its turn"
    );
}

/// CLAP marks `gui.request_resize` `[thread-safe & !floating]`, so a plugin
/// may raise it from inside `process()`. The request-notifier channel the
/// `[main-thread]` asks wake copies the instance id onto the heap and takes
/// an allocator lock, which on the render thread is a missed device period —
/// so this ask must record its size and raise the wait-free hint, and touch
/// the channel not at all.
#[test]
fn a_resize_request_records_without_waking_the_allocating_channel() {
    // The resize hint is process-wide, so a raise from any other test
    // landing between this test's clear and its assert would mask a deleted
    // raise. RESIZE_SIGNAL_TEST_LOCK prevents that only because every
    // raiser in the crate — this module's tests and the wrapper's alike —
    // holds it; an unserialised raiser anywhere reopens the window.
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);
    take_pending_editor_resize_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    let accepted = unsafe { host_gui_request_resize(&host as *const clap_host, 1024, 768) };

    assert!(accepted, "the ask is recorded, only silently");
    assert!(
        requests.lock().expect("request log").is_empty(),
        "a resize request must not send on the channel, which allocates"
    );
    assert!(
        take_pending_editor_resize_signal(),
        "the drain thread's wake is the process-wide hint"
    );
    assert!(state.take_editor_resize().is_some());
}

/// Width and height are packed into one atomic, so a swap cannot report one
/// dimension of this ask beside the other of the last one. Values that
/// differ in both halves, and that are not each other reversed, are what
/// distinguishes a correct packing from a transposed one.
#[test]
fn the_newest_requested_size_replaces_an_unread_older_one() {
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, _requests) = state_with_open_editor();
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_gui_request_resize(&host as *const clap_host, 640, 480) };
    // SAFETY: as above.
    unsafe { host_gui_request_resize(&host as *const clap_host, 1280, 720) };

    assert_eq!(state.take_editor_resize(), Some((1280, 720)));
}

/// A window with no area is not a size the plugin can be drawn at, and the
/// zero packing is what "nothing pending" means — so it must never be
/// recorded as a request.
#[test]
fn a_resize_request_with_no_area_is_refused_rather_than_recorded() {
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, requests) = state_with_open_editor();
    let host = host_with_state(&state);
    take_pending_editor_resize_signal();

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    let zero_width = unsafe { host_gui_request_resize(&host as *const clap_host, 0, 480) };
    // SAFETY: as above.
    let zero_height = unsafe { host_gui_request_resize(&host as *const clap_host, 640, 0) };

    assert!(!zero_width);
    assert!(!zero_height);
    assert_eq!(state.take_editor_resize(), None);
    assert!(requests.lock().expect("request log").is_empty());
    assert!(
        !take_pending_editor_resize_signal(),
        "a refused ask must not wake the drain for nothing"
    );
}

/// `true` from `request_resize` tells the plugin the host took the size. A
/// plugin whose editor has no host window would be told a size was applied
/// that nothing could apply.
#[test]
fn a_resize_request_is_refused_while_no_editor_window_is_installed() {
    let (state, _requests) = state_with_open_editor();
    state.set_editor_resize_available(false);
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    let accepted = unsafe { host_gui_request_resize(&host as *const clap_host, 1024, 768) };

    assert!(!accepted);
    assert_eq!(state.take_editor_resize(), None);
}

/// Closing the editor drops a size asked for against the window that is
/// going away: applying it to whichever window opens next would resize an
/// editor to a size its plugin never asked for.
#[test]
fn closing_the_editor_discards_a_size_that_was_never_applied() {
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, _requests) = state_with_open_editor();
    let host = host_with_state(&state);
    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    unsafe { host_gui_request_resize(&host as *const clap_host, 1024, 768) };

    state.set_editor_resize_available(false);

    assert_eq!(state.take_editor_resize(), None);
}

/// The plugin thread stores its size without holding anything, so a store
/// can land *after* the release has withdrawn availability and cleared the
/// slot — the withdrawal cannot order a call that already read the flag.
/// Only clearing on the way back in stops that dead window's size being
/// applied to the editor opening now.
#[test]
fn a_size_that_raced_the_editors_release_is_not_applied_to_the_next_editor() {
    let (state, _requests) = state_with_open_editor();

    state.set_editor_resize_available(false);
    // The raced store, reconstructed: the plugin thread had already passed
    // the availability check when the release ran.
    state
        .pending_editor_resize
        .store(pack_editor_size(1024, 768), Ordering::Release);

    state.set_editor_resize_available(true);

    assert_eq!(
        state.take_editor_resize(),
        None,
        "the next editor must open with nothing pending against it"
    );
}

/// An instance loaded before the engine ran has an editor window and no
/// host-request wake yet; the editor drain serves it all the same, so its
/// resize is recorded rather than refused.
#[test]
fn a_resize_request_is_recorded_with_a_window_and_no_wake_installed() {
    let _guard = resize_signal_guard();
    let state = HostCallbackState::default();
    state.set_editor_resize_available(true);
    let host = host_with_state(&state);

    // SAFETY: `host` is a live local descriptor whose `host_data` points at
    // a `state` that outlives the call.
    let accepted = unsafe { host_gui_request_resize(&host as *const clap_host, 1024, 768) };
    assert!(accepted);
    assert_eq!(state.take_editor_resize(), Some((1024, 768)));
}
