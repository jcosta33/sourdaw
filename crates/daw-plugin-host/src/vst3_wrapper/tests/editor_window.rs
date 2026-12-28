//! Editor resizing, scaling, and window constraints.

use super::*;

/// The host does not get to pick the size. `checkSizeConstraint` is where the
/// view rewrites a request into one it will actually run at, and a host that
/// applies its own number instead leaves the editor drawing outside its window.
#[test]
fn a_host_initiated_resize_lands_on_the_size_the_view_constrained_it_to() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let granted = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect("a resizable editor must accept a constrained size");

    assert_eq!(
        granted,
        EditorSize {
            width: 640,
            height: 480
        },
        "the host must land on the size checkSizeConstraint wrote, not the one it asked for"
    );
    assert_eq!(
        editor.on_size(),
        Some((640, 480)),
        "the view must be told the constrained size"
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&(640, 480)),
        "the host window must end up at the constrained size too"
    );
}

/// `canResize` is the plugin's answer to whether the question may be asked at
/// all. Asking anyway, or forcing the size past a refusal, is how a fixed-layout
/// editor ends up clipped.
#[test]
fn a_fixed_size_editor_is_never_asked_to_change_size() {
    let editor = FakeEditor::sized(800, 600);
    editor.fixed_size.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let refusal = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect_err("a fixed-size editor must refuse");

    assert_eq!(refusal, EditorError::FixedSize);
    assert_eq!(refusal.to_string(), "[VST3] this editor is a fixed size");
    assert!(
        editor.position_of("checkSizeConstraint").is_none(),
        "a fixed-size editor must not be asked to constrain a size, got: {:?}",
        editor.calls()
    );
    assert_eq!(
        editor.on_size(),
        None,
        "a refused resize must not move the view"
    );
}

/// A view may refuse a size outright rather than constrain it. The host stops
/// there: telling it to move anyway is a size it said it will not run at.
#[test]
fn a_size_the_view_refuses_outright_stops_the_host_resize() {
    let editor = FakeEditor::sized(800, 600);
    editor.refuses_constraints.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let refusal = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect_err("a refused size must not be applied");

    assert_eq!(refusal, EditorError::SizeRefused);
    assert_eq!(
        refusal.to_string(),
        "[VST3] this editor refused the requested size"
    );
    assert!(
        editor.position_of("checkSizeConstraint").is_some(),
        "the host must have asked before giving up, got: {:?}",
        editor.calls()
    );
    assert_eq!(editor.on_size(), None);
}

/// The shell drags the window; the format seam is the only route from there to
/// the plugin. A resize that stops at the wrapper leaves the editor drawing at
/// the size it opened inside a window the user just made a different shape.
#[test]
fn a_host_window_resize_crosses_the_format_seam_and_lands_on_the_constrained_size() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let granted = wrapper
        .request_editor_size(1000, 900)
        .expect("a resizable editor must accept a constrained size");

    assert_eq!(
        granted,
        (640, 480),
        "the seam must report the size checkSizeConstraint wrote, which is the one the window snaps to"
    );
    assert!(
        editor.position_of("checkSizeConstraint").is_some(),
        "the request must have been put to the view, got: {:?}",
        editor.calls()
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&(640, 480)),
        "the host window must end up at the size the plugin granted"
    );
}

/// The window's own resizability follows this answer, so it is read before a
/// user can drag anything. A wrapper that answers for itself either freezes a
/// resizable editor's window or offers a drag a fixed-layout editor will refuse.
#[test]
fn the_seam_answers_resizability_from_the_open_editors_own_can_resize() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    assert!(
        !wrapper.editor_can_resize(),
        "a plugin whose editor is not open has no size to accept"
    );
    let refusal = wrapper
        .request_editor_size(1000, 900)
        .expect_err("a closed editor cannot be resized");
    assert!(
        matches!(refusal, PluginError::Vst3(Vst3Error::NoOpenEditor { .. })),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "[VST3] 'Fake Plugin' has no open editor to address"
    );

    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    assert!(wrapper.editor_can_resize());

    editor.fixed_size.store(true, Ordering::Release);
    assert!(
        !wrapper.editor_can_resize(),
        "the answer must be the view's, read when it is asked"
    );
}

/// A window dragged to a display of a different density has to tell the editor,
/// and then find out what the editor became: the rect is worth a different
/// number of window units at the new scale. Restating one without the other
/// leaves the editor drawing at one density in a window sized for another.
#[test]
fn a_display_scale_change_restates_the_scale_and_renegotiates_the_size() {
    let editor = FakeEditor::sized(800, 600);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    let opened = editor.call_count();

    let granted = wrapper
        .apply_editor_content_scale(2.0)
        .expect("an open editor must accept the scale of the display it moved to");

    // macOS states its `ViewRect` in the same logical points the window seam
    // sizes in, so nothing is restated there and the rect does not change.
    // Windows and X11 state physical pixels: the same editor occupies twice the
    // rect, and is worth the same number of window units.
    let view_units = if crate::vst3_editor::platform_states_content_scale() {
        2
    } else {
        1
    };
    assert_eq!(
        editor.content_scales().last(),
        (view_units == 2).then_some(&2.0),
        "only a platform whose view rect is physical is told a scale"
    );
    assert_eq!(
        editor.on_size(),
        Some((800 * view_units, 600 * view_units)),
        "the view must be renegotiated into the rect it occupies at the new scale"
    );
    assert!(
        editor.calls_since(opened).contains(&"checkSizeConstraint"),
        "the size must be put back to the view, got: {:?}",
        editor.calls_since(opened)
    );
    assert_eq!(
        granted,
        (800, 600),
        "the window keeps the units it had: it is the density inside them that changed"
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&granted),
        "the window must be moved to the size the seam reported"
    );
}

/// A view is told the rectangle it asked for. A host that normalises the ask to
/// the origin hands back a rect the plugin did not write, and a view that placed
/// itself away from the origin lays out against a position it never chose.
#[test]
fn the_view_is_told_the_rect_it_asked_for_rather_than_one_moved_to_the_origin() {
    let editor = FakeEditor::sized(800, 600);
    *editor.ask_origin.lock().expect("origin mutex") = (20, 30);
    *editor.resize_from_attach.lock().expect("resize mutex") = Some((1024, 768));
    let (window, _sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    assert_eq!(
        editor.on_size_origin(),
        Some((20, 30)),
        "the origin the plugin wrote must survive the handshake"
    );
    assert_eq!(editor.on_size(), Some((1024, 768)));
}

/// A view may refuse the size it just asked for. The host has already moved its
/// window by then, and leaving it there strands the editor inside a window of a
/// shape it rejected — so the window and the recorded size both go back.
#[test]
fn a_view_that_refuses_the_size_it_asked_for_leaves_the_window_where_it_was() {
    let editor = FakeEditor::sized(800, 600);
    *editor.resize_from_attach.lock().expect("resize mutex") = Some((1024, 768));
    editor.refuses_on_size.store(true, Ordering::Release);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    let size = wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    assert_eq!(
        editor.attach_resize_result.load(Ordering::Acquire),
        kResultFalse,
        "a resize the view refused must be reported as refused"
    );
    assert_eq!(
        *window_sizes.lock().expect("window size mutex"),
        [(800, 600), (1024, 768), (800, 600)],
        "the window must be put back to the size the view is still at"
    );
    assert_eq!(
        size,
        (800, 600),
        "the host must not report a size the view refused"
    );
    assert_eq!(
        wrapper.editor().expect("the editor is open").size().width,
        800
    );
}

/// The host's own resize is the same handshake in the same order: the window
/// moves first, and only then is the view told to move into it. A view told to
/// move first lays itself out against the window it is still in.
#[test]
fn a_host_initiated_resize_moves_the_window_before_it_tells_the_view() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    let (window, _sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let opened = editor.call_count();
    wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect("a resizable editor must accept a constrained size");

    assert_eq!(
        editor.calls_since(opened),
        ["checkSizeConstraint", "resizeWindow", "onSize"],
        "the host must resize its own window before it tells the view to move"
    );
}

/// The same refusal on the host's side of the handshake: a view that will not
/// move leaves the host holding a window it changed for nothing.
#[test]
fn a_host_initiated_resize_the_view_refuses_puts_the_window_back() {
    let editor = FakeEditor::sized(800, 600);
    *editor.constrained_to.lock().expect("size mutex") = Some((640, 480));
    editor.refuses_on_size.store(true, Ordering::Release);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let opened = editor.call_count();
    let refusal = wrapper
        .editor()
        .expect("the editor is open")
        .request_size(EditorSize {
            width: 1000,
            height: 900,
        })
        .expect_err("a view that refuses to move must fail the resize");

    assert_eq!(refusal, EditorError::ConstrainedSizeRefused);
    assert_eq!(
        refusal.to_string(),
        "[VST3] this editor refused to move to the constrained size"
    );
    assert_eq!(
        editor.calls_since(opened),
        [
            "checkSizeConstraint",
            "resizeWindow",
            "onSize",
            "resizeWindow"
        ],
        "the window must be put back after the view refuses"
    );
    assert_eq!(
        window_sizes.lock().expect("window size mutex").last(),
        Some(&(800, 600))
    );
    assert_eq!(
        wrapper.editor().expect("the editor is open").size(),
        EditorSize {
            width: 800,
            height: 600
        },
        "a refused resize must leave the recorded size where it was"
    );
}

/// Plugins exist that only know their editor's size once they can see a parent.
/// Refusing them outright on the pre-attach read is refusing an editor that
/// works; the host attaches and asks again instead.
#[test]
fn a_view_that_states_its_size_only_once_attached_still_opens() {
    let editor = FakeEditor::sized(800, 600);
    editor
        .states_size_only_when_attached
        .store(true, Ordering::Release);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);

    let size = wrapper
        .open_gui(ptr::null_mut())
        .expect("a view that sizes itself after the attach must still open");

    assert_eq!(
        size,
        (800, 600),
        "the size read after the attach is the one the host reports"
    );
    assert!(
        window_sizes.lock().expect("window size mutex").is_empty(),
        "with no size to state yet there is no pre-attach resize to make, and the \
         caller sizes the window from the size the open reported"
    );
    assert!(
        editor.position_of("attached").is_some(),
        "the host must attach before it can ask again, got: {:?}",
        editor.calls()
    );
}

/// A view that never states a size cannot be shown in any window, so the open
/// fails — but it is attached by then, and a view released while attached leaves
/// the plugin's child window parented to a window that is about to go away.
#[test]
fn a_view_that_never_states_a_size_is_detached_before_the_open_fails() {
    let editor = FakeEditor::sized(800, 600);
    editor.states_no_size.store(true, Ordering::Release);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);

    let refusal = wrapper
        .open_gui(ptr::null_mut())
        .expect_err("an editor with no size must refuse to open");

    assert!(
        matches!(
            refusal,
            PluginError::Vst3(Vst3Error::Editor(EditorError::NoStatedSize { .. }))
        ),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "[VST3] 'Fake Plugin' would not state a size for its editor"
    );
    let calls = editor.calls();
    let attached = editor
        .position_of("attached")
        .expect("the host must have attached before it could ask again");
    let removed = editor
        .position_of("removed")
        .expect("an attached view must be detached before it is released");
    let released = editor
        .position_of("release")
        .expect("the host must release the view");
    assert!(
        attached < removed && removed < released,
        "the failed open must detach before it releases, got: {calls:?}"
    );
}

/// A closed editor's frame must stop answering for its view. A `resizeView`
/// already in flight on another thread would otherwise be served through a view
/// the close has released — and `setFrame(null)` alone does not stop it, because
/// a plugin may hold the frame past it.
#[test]
fn a_resize_arriving_after_the_editor_closed_is_refused_rather_than_answered() {
    let editor = FakeEditor::sized(800, 600);
    let (window, window_sizes) = recording_window(&editor);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper.set_editor_window_resizer(window);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let frame = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame");
    // Retained so the view outlives the editor that owned it: the question is
    // what the host answers, and a released view could not be asked at all.
    // SAFETY: the view is live and owned by the open editor at this point.
    let view = unsafe { ComRef::from_raw(editor.view.load(Ordering::Acquire)) }
        .expect("the fake plugin created a view")
        .to_com_ptr();

    wrapper.close_gui();

    let mut rect = ViewRect {
        left: 0,
        top: 0,
        right: 1024,
        bottom: 768,
    };
    // SAFETY: the frame and the view are both retained by this test.
    let answer = unsafe { frame.resizeView(view.as_ptr(), &mut rect) };

    assert_eq!(
        answer, kInvalidArgument,
        "a frame whose editor is gone must not answer for it"
    );
    assert_eq!(
        editor.on_size(),
        None,
        "no onSize may reach a view the host has released"
    );
    assert_eq!(
        *window_sizes.lock().expect("window size mutex"),
        [(800, 600)],
        "a refused resize must not move the host window"
    );
}

/// A Wayland session has no X11 window id to embed into, and the format's own
/// Wayland route runs through host objects this host does not implement. The
/// refusal has to name them, and it has to come before the plugin is put to the
/// trouble of building a view.
#[test]
fn a_wayland_session_refuses_before_the_plugin_is_asked_for_a_view() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let wrapper = load(&state, COMBINED_CID);
    let controller = wrapper
        .instance
        .controller()
        .expect("the fake plugin has a controller")
        .clone();

    // SAFETY: the null handle is never read — this call is refused for the
    // session it names before the plugin is asked for a view at all.
    let Err(refusal) = (unsafe {
        Vst3Editor::open(
            &controller,
            ptr::null_mut(),
            "Fake Plugin",
            EditorSession::WaylandWithoutXServer,
            None,
            DEFAULT_EDITOR_CONTENT_SCALE,
        )
    }) else {
        panic!("a Wayland session must be refused");
    };

    assert!(
        matches!(refusal, EditorError::SessionRefused { .. }),
        "got: {refusal}"
    );
    let text = refusal.to_string();
    assert!(
        text.contains("IWaylandHost") && text.contains("IWaylandFrame"),
        "the refusal must name the host interfaces that are missing, got: {text}"
    );
    assert_eq!(
        text,
        "[VST3] this is a Wayland session with no X server behind it, and Sourdaw's editor \
         host implements neither IWaylandHost nor IWaylandFrame, so a VST3 editor cannot be \
         embedded ('Fake Plugin')"
    );
    assert_eq!(
        editor.create_view_calls.load(Ordering::Acquire),
        0,
        "the refusal must come before the plugin is asked for a view"
    );
}
