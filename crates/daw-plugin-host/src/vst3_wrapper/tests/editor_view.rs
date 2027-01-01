//! Editor view creation, framing, and capability probes.

use super::*;

// ── Editor ──────────────────────────────────────────────────────────────

/// The join order is a contract. A view attached with no frame has nowhere to
/// send the resize it performs while laying itself out, and a view released
/// while still attached leaves the plugin's own child window parented to a host
/// window that is about to be destroyed.
#[test]
fn the_host_frames_a_view_before_attaching_it_and_detaches_it_before_releasing_it() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    let window_handle = 0x1234_usize as *mut std::ffi::c_void;

    let size = wrapper
        .open_gui(window_handle)
        .expect("the fake editor opens");

    assert_eq!(size, (800, 600));
    assert_eq!(
        editor.attached_to.load(Ordering::Acquire),
        window_handle,
        "the view must be attached to the handle the host was given"
    );
    let calls = editor.calls();
    let framed = editor
        .position_of("setFrame")
        .expect("the host must give the view a frame");
    let attached = editor
        .position_of("attached")
        .expect("the host must attach the view");
    assert!(
        framed < attached,
        "setFrame must precede attached, got: {calls:?}"
    );
    assert!(
        editor.position_of("release").is_none(),
        "the view must still be alive while the editor is open, got: {calls:?}"
    );

    wrapper.close_gui();

    let calls = editor.calls();
    let removed = editor
        .position_of("removed")
        .expect("the host must detach the view");
    let cleared = editor
        .position_of("clearFrame")
        .expect("the host must take its frame back off the view");
    let released = editor
        .position_of("release")
        .expect("the host must release the view");
    assert!(
        removed < cleared && cleared < released,
        "close must run removed, then clear the frame, then release, got: {calls:?}"
    );
}

/// The platform strings are not interchangeable: attaching with the wrong one
/// hands the plugin a window of a kind it cannot draw into. The view is asked
/// for by the editor view type, which is the only one a host wants.
#[test]
fn the_host_asks_for_an_editor_view_and_names_this_platforms_window_kind() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let platform_type = if cfg!(target_os = "macos") {
        "NSView"
    } else if cfg!(target_os = "windows") {
        "HWND"
    } else {
        "X11EmbedWindowID"
    };
    let named = editor.platform_types();
    assert!(
        named.contains(&"view:editor".to_string()),
        "the host must create the editor view, got: {named:?}"
    );
    assert!(
        named.iter().filter(|value| *value == platform_type).count() == 2,
        "the host must ask about and attach with {platform_type}, got: {named:?}"
    );
}

/// A view that cannot be embedded on this platform must not be attached to a
/// window of a kind it does not understand — and the host must say so rather
/// than report an editor that never appears.
#[test]
fn a_view_that_refuses_this_platform_is_not_attached() {
    let editor = FakeEditor::sized(800, 600);
    editor.refuses_platform.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    let refusal = wrapper
        .open_gui(ptr::null_mut())
        .expect_err("an unsupported platform must refuse");

    assert!(
        matches!(
            refusal,
            PluginError::Vst3(Vst3Error::Editor(
                EditorError::PlatformTypeUnsupported { .. }
            ))
        ),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "[VST3] 'Fake Plugin' has an editor, but not one this platform can embed"
    );
    assert!(
        editor.position_of("attached").is_none(),
        "a refused platform must not be attached, got: {:?}",
        editor.calls()
    );
}

/// The whole of VST3's resize contract: the plugin asks, the host resizes its
/// window, the host tells the view what it granted, and only then does the ask
/// return. A host that defers any of it leaves the plugin drawing at the old
/// size inside a window that already changed.
///
/// The nested ask is the other half. A plugin is entitled to ask again from
/// inside `onSize`, and a host that answers it recurses until the stack runs
/// out — so the second ask is refused rather than served.
///
/// The window is part of the contract, not scenery: this drives the same
/// [`EditorWindowResizer`] seam the shell's window implements, and asserts what
/// that window was holding at the instant the view was told its size. A host
/// that granted a size its window had not taken yet fails here.
#[test]
fn a_plugins_resize_completes_on_one_callstack_and_a_nested_one_is_refused() {
    let editor = FakeEditor::sized(800, 600);
    *editor.resize_from_attach.lock().expect("resize mutex") = Some((1024, 768));
    *editor.resize_from_on_size.lock().expect("resize mutex") = Some((1200, 900));
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    let size = wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    assert!(
        editor
            .on_size_arrived_before_resize_view_returned
            .load(Ordering::Acquire),
        "onSize must have arrived before resizeView returned, got: {:?}",
        editor.calls()
    );
    assert_eq!(
        editor.calls(),
        [
            "isPlatformTypeSupported",
            "setFrame",
            "resizeWindow",
            "attached",
            "resizeWindow",
            "onSize",
        ],
        "the host must resize its own window before it tells the view the granted size"
    );
    assert_eq!(
        *window_sizes.lock().expect("window size mutex"),
        [(800, 600), (1024, 768)]
    );
    assert_eq!(
        editor.on_size(),
        Some((1024, 768)),
        "the view must be told the size the host granted"
    );
    assert_eq!(
        *editor
            .host_window_size_at_on_size
            .lock()
            .expect("window size mutex"),
        Some((1024, 768)),
        "the host window must already hold the granted size when the view is told it"
    );
    assert_eq!(
        editor.attach_resize_result.load(Ordering::Acquire),
        kResultTrue,
        "a granted resize must be reported as granted"
    );
    assert_eq!(
        editor.nested_resize_result.load(Ordering::Acquire),
        kResultFalse,
        "a resize asked for from inside onSize must be refused, not served"
    );
    assert_eq!(
        wrapper
            .editor()
            .expect("the editor is open")
            .frame_state()
            .refused_nested_resizes(),
        1
    );
    assert_eq!(
        size,
        (1024, 768),
        "the size the host reports must be the one the handshake landed on"
    );
}

/// A null `createView` is the only way VST3 says "this plugin has no editor".
/// A host that reports one anyway opens an empty window over nothing.
#[test]
fn a_plugin_whose_create_view_answers_null_has_no_editor_and_refuses_to_open_one() {
    let state = FakeState::new();
    let mut wrapper = load(&state, COMBINED_CID);

    assert!(!wrapper.has_gui());

    let refusal = wrapper
        .open_gui(ptr::null_mut())
        .expect_err("a plugin with no editor must refuse to open one");
    assert!(
        matches!(
            refusal,
            PluginError::Vst3(Vst3Error::Editor(EditorError::NoEditor { .. }))
        ),
        "got: {refusal}"
    );
    assert_eq!(refusal.to_string(), "[VST3] 'Fake Plugin' offers no editor");
}

/// The other side of the same question: a plugin that does answer with a view
/// has an editor, and the host must not need anything but `createView` to find
/// out.
#[test]
fn a_plugin_that_answers_create_view_with_a_view_has_an_editor() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let wrapper = load(&state, COMBINED_CID);

    assert!(wrapper.has_gui());
    assert!(
        editor.create_view_calls.load(Ordering::Acquire) >= 1,
        "the answer must come from the plugin's own createView"
    );

    // Asked twice, created once: the probe is a real view creation, so repeating
    // it on every capability read would churn plugin resources for an answer
    // that cannot change.
    assert!(wrapper.has_gui());
    assert_eq!(editor.create_view_calls.load(Ordering::Acquire), 1);
}

/// The support probe answers synchronously, on whatever thread asked it: the
/// backend owns no thread of its own, by the same contract as every other
/// editor call — the loader carries the ask to the shell's UI thread
/// (`editor_support_on_ui_thread` in the native load path), and a backend that
/// deferred the ask or re-threaded it internally would break that carry's
/// synchronous answer. Asked from a thread that is not this one, because the
/// load path asks from a worker.
#[test]
fn the_editor_support_probe_answers_on_the_thread_that_asked() {
    let asking = std::thread::spawn(move || {
        let editor = FakeEditor::sized(800, 600);
        let state = state_with_editor(&editor);
        let wrapper = load(&state, COMBINED_CID);
        let offered = wrapper.has_gui();
        (
            offered,
            std::thread::current().id(),
            editor.create_view_threads(),
        )
    });
    let (offered, asking_thread, asked_on) = asking.join().expect("the asking thread must finish");

    assert!(
        offered,
        "a plugin that answers createView with a view offers an editor"
    );
    assert_eq!(
        asked_on,
        vec![asking_thread],
        "createView must run once, synchronously, on the thread that asked"
    );
    assert_ne!(
        asking_thread,
        std::thread::current().id(),
        "the asking thread must not be this one, or this test proves nothing"
    );
}
