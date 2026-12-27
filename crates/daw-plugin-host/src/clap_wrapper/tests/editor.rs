//! Editor window sizing, display scale and resize policy.

use super::support::*;
use super::*;

// ── Plugin-initiated host requests: editor resize + state dirty ─────

/// The size a plugin asks for has to arrive at the host window intact.
/// Asserting the dimensions rather than the call is the whole point: the
/// old callback answered `true` and dropped them, which a "the resizer ran"
/// assertion would have accepted.
#[test]
fn a_resize_request_reaches_the_host_window_carrying_its_dimensions() {
    // The accepted ask raises the process-wide resize hint, so this test
    // must serialise against every asserter of that hint, which all live
    // in the host module's tests.
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    let applied: Arc<std::sync::Mutex<Vec<(u32, u32)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = Arc::clone(&applied);
    assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
    wrapper.set_editor_window_resizer(Arc::new(move |width, height| {
        sink.lock().expect("resize log").push((width, height));
    }));

    assert!(
        wrapper.host_state.request_editor_resize(1024, 768),
        "an open editor with a wake installed accepts the request"
    );
    assert_eq!(wrapper.apply_pending_editor_resize(), Some((1024, 768)));

    assert_eq!(
        applied.lock().expect("resize log").as_slice(),
        [(1024, 768)],
        "the window is resized to the size the plugin named"
    );
    assert_eq!(
        wrapper.apply_pending_editor_resize(),
        None,
        "one request resizes the window once, not on every later control-path visit"
    );
}

/// Closing the editor takes its window away, so a size accepted against it
/// must stop being answerable — otherwise the next editor opens at the
/// previous one's size.
#[test]
fn closing_the_editor_stops_the_backend_answering_resize_requests() {
    // The ask accepted before the close raises the process-wide resize
    // hint, so this test must serialise against every asserter of it.
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    assert!(wrapper.set_plugin_host_request_notifier(Box::new(|_| {})));
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));
    assert!(wrapper.host_state.request_editor_resize(1024, 768));

    wrapper.close_gui();

    assert!(
        !wrapper.host_state.request_editor_resize(640, 480),
        "with no window to resize the request is refused rather than accepted and dropped"
    );
    assert_eq!(
        wrapper.apply_pending_editor_resize(),
        None,
        "the size accepted before the close is discarded with the window"
    );
}

/// An instance the host never installed a wake on — one loaded before the
/// native engine ran — still has its editor drain, so a resize its window
/// can take is accepted and applied rather than refused.
#[test]
fn an_editor_resize_is_applied_with_a_window_and_no_wake_installed() {
    let _guard = RESIZE_SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    wrapper.set_editor_window_resizer(Arc::new(|_, _| {}));

    assert!(wrapper.host_state.request_editor_resize(1024, 768));
    assert_eq!(wrapper.apply_pending_editor_resize(), Some((1024, 768)));
}

/// An edit inside the plugin's own editor has to cross from the callback
/// thread to the control path, and be reported exactly once so the project
/// is marked dirty per edit rather than on every later wake.
#[test]
fn a_state_dirty_signal_crosses_to_the_control_path_and_is_consumed_once() {
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    assert!(!AudioPlugin::take_state_dirty(&mut wrapper));

    wrapper.host_state.mark_state_dirty();

    assert!(AudioPlugin::take_state_dirty(&mut wrapper));
    assert!(!AudioPlugin::take_state_dirty(&mut wrapper));
}

// ── The editor is told the host's display scale ───────────────────────

/// The host states its display scale before the editor opens; a plugin
/// told 1.0 on a 2.0 screen lays its editor out at half size. The old code
/// hardcoded 1.0 and dropped whatever the host had stated.
///
/// The expectation is the platform's, because the open path this drives is:
/// win32 and x11 are told the host's scale, and cocoa — whose logical sizes
/// already carry the OS scale — is told nothing at all.
#[test]
fn opening_the_editor_hands_the_plugin_the_host_stated_scale() {
    let _guard = GUI_SCALE_TEST_LOCK.lock().unwrap();
    SCALES_PASSED_TO_PLUGIN.lock().unwrap().clear();
    NEGOTIATED_GUI_API.lock().unwrap().clear();
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(scale_recording_get_extension);
    let plugin_ptr = Box::into_raw(Box::new(plugin)) as *const clap_plugin;
    // SAFETY: `plugin_ptr` is the leaked boxed stub just built, live for the test.
    let plugin_ref = unsafe { &*plugin_ptr };
    // SAFETY: the live stub instance, and the struct CLAP defines for the id.
    let gui_ext =
        unsafe { ClapWrapper::query_extension::<clap_plugin_gui>(plugin_ref, CLAP_EXT_GUI) };
    let mut wrapper = stub_wrapper(plugin_ptr);
    wrapper.gui_ext = gui_ext;

    wrapper.set_editor_content_scale(2.0);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the recording gui opens");

    assert_eq!(
        NEGOTIATED_GUI_API.lock().unwrap().as_str(),
        ClapWrapper::platform_api().to_str().expect("api is utf-8"),
        "the test opens the editor through this platform's own window API"
    );
    let stated: &[f64] = if ClapWrapper::scale_applies_to(ClapWrapper::platform_api()) {
        &[2.0]
    } else {
        &[]
    };
    assert_eq!(
        SCALES_PASSED_TO_PLUGIN.lock().unwrap().as_slice(),
        stated,
        "set_scale receives the host's display scale, not a hardcoded 1.0, and a \
             logical-pixel API receives no scale at all"
    );
}

#[test]
fn an_unusable_scale_is_ignored_rather_than_stored() {
    let mut wrapper = stub_wrapper(stub_plugin_ptr());

    wrapper.set_editor_content_scale(0.0);
    wrapper.set_editor_content_scale(-1.0);
    wrapper.set_editor_content_scale(f64::NAN);

    assert_eq!(
        wrapper.editor_content_scale,
        crate::traits::DEFAULT_EDITOR_CONTENT_SCALE,
        "a scale with no meaning cannot replace the one that has a default"
    );
}

/// gui.h's own rule: set_scale is for physical-pixel window APIs, and
/// cocoa "uses logical size, don't call set_scale". The OS already applied
/// the scale in a cocoa editor's logical size, so a host that passes its
/// 2.0 on top of that double-sizes the editor — and JUCE wrappers honor
/// the call, so the host is the one who must not make it.
#[test]
fn set_scale_is_skipped_for_the_logical_pixel_cocoa_api() {
    use clap_sys::ext::gui::{CLAP_WINDOW_API_COCOA, CLAP_WINDOW_API_WIN32, CLAP_WINDOW_API_X11};

    assert!(!ClapWrapper::scale_applies_to(CLAP_WINDOW_API_COCOA));
    assert!(ClapWrapper::scale_applies_to(CLAP_WINDOW_API_X11));
    assert!(ClapWrapper::scale_applies_to(CLAP_WINDOW_API_WIN32));
}

/// The same clause decides the units: a window API told a scale states its
/// sizes in physical pixels, and the seam converts them. Rounded, and
/// floored at one — a size scaled away to nothing is not a smaller editor,
/// it is no editor.
#[test]
fn a_size_crossing_the_unit_boundary_is_rounded_and_never_reaches_zero() {
    assert_eq!(ClapWrapper::scaled_size((500, 450), 2.0), (1000, 900));
    assert_eq!(
        ClapWrapper::scaled_size((1001, 751), 1.0 / 1.25),
        (801, 601)
    );
    assert_eq!(ClapWrapper::scaled_size((1, 1), 1.0 / 100.0), (1, 1));
}

// ── The host's window and the editor's size move together ─────────────

/// The user drags the window; the plugin decides what it will run at. A host
/// that applies its own number leaves the editor drawing outside its window,
/// and one that tells the plugin before moving the window has it lay out
/// against the shape it is leaving.
#[test]
fn a_host_window_resize_lands_on_the_size_the_plugin_adjusted_it_to() {
    let _guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let mut wrapper = wrapper_with_open_editor(resizable_get_extension);

    let granted = wrapper
        .request_editor_size(1000, 900)
        .expect("a resizable editor must accept an adjusted size");

    assert_eq!(
        granted,
        (800, 600),
        "the seam must report what adjust_size wrote, which is the size the window snaps to"
    );
    assert_eq!(
        editor_steps(),
        [
            "adjust_size(1000x900)",
            "window(800x600)",
            "set_size(800x600)"
        ],
        "the window must be moved to the adjusted size before the plugin is told to move into it"
    );
}

/// `can_resize` is the plugin's own answer, and gui.h defines the whole
/// host-driven sequence as reachable only through it. A host that asks
/// anyway drags a fixed-layout editor into a shape it never agreed to.
#[test]
fn a_fixed_size_editor_is_never_asked_for_a_size_the_host_chose() {
    let _guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let mut wrapper = wrapper_with_open_editor(fixed_size_get_extension);

    assert!(!wrapper.editor_can_resize());

    let refusal = wrapper
        .request_editor_size(1000, 900)
        .expect_err("a fixed-size editor must refuse a host-chosen size");

    assert!(
        matches!(refusal, ClapError::NoResizableEditor { .. }),
        "got: {refusal}"
    );
    assert_eq!(
        refusal.to_string(),
        "Plugin 'stub' has no resizable open editor"
    );
    assert_eq!(
        editor_steps(),
        Vec::<String>::new(),
        "neither the plugin nor the window may move for a refused resize"
    );
}

// ── Aspect ratio from clap_plugin_gui.get_resize_hints ────────────────

#[test]
fn resize_hints_preserve_aspect_ratio_when_both_axes_and_positive_dimensions_apply() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();
    let wrapper = wrapper_with_resize_hints(true, true, hints_16_by_9(true, true, true));

    assert!(wrapper.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&wrapper), Some(16.0 / 9.0));
}

#[test]
fn resize_hints_clear_aspect_ratio_when_preserve_flag_is_false() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();
    let wrapper = wrapper_with_resize_hints(true, true, hints_16_by_9(true, true, false));

    assert!(wrapper.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&wrapper), None);
}

#[test]
fn resize_hints_clear_aspect_ratio_for_single_axis_resize() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();

    let horiz_only = wrapper_with_resize_hints(true, true, hints_16_by_9(true, false, true));
    assert!(horiz_only.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&horiz_only), None);

    let vert_only = wrapper_with_resize_hints(true, true, hints_16_by_9(false, true, true));
    assert!(vert_only.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&vert_only), None);
}

#[test]
fn resize_hints_refusing_both_axes_disable_resize_and_clear_aspect_ratio() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();
    let wrapper = wrapper_with_resize_hints(true, true, hints_16_by_9(false, false, true));

    assert!(!wrapper.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&wrapper), None);
}

#[test]
fn resize_hints_with_zero_aspect_dimension_clear_aspect_ratio() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();

    let zero_width = wrapper_with_resize_hints(
        true,
        true,
        clap_gui_resize_hints {
            can_resize_horizontally: true,
            can_resize_vertically: true,
            preserve_aspect_ratio: true,
            aspect_ratio_width: 0,
            aspect_ratio_height: 9,
        },
    );
    assert!(zero_width.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&zero_width), None);

    let zero_height = wrapper_with_resize_hints(
        true,
        true,
        clap_gui_resize_hints {
            can_resize_horizontally: true,
            can_resize_vertically: true,
            preserve_aspect_ratio: true,
            aspect_ratio_width: 16,
            aspect_ratio_height: 0,
        },
    );
    assert!(zero_height.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&zero_height), None);
}

#[test]
fn non_resizable_editor_ignores_aspect_ratio_hints() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();
    let wrapper = wrapper_with_resize_hints(false, true, hints_16_by_9(true, true, true));

    assert!(!wrapper.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&wrapper), None);
}

#[test]
fn missing_or_false_resize_hints_leave_resize_free_with_no_aspect_ratio() {
    let _resize_guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let _hints_guard = RESIZE_HINTS_TEST_LOCK.lock().unwrap();

    let false_hints = wrapper_with_resize_hints(true, false, hints_16_by_9(true, true, true));
    assert!(false_hints.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&false_hints), None);

    *RESIZE_HINTS_FIXTURE.lock().unwrap() = ResizeHintsFixture {
        can_resize: true,
        get_resize_hints_returns: false,
        hints: hints_16_by_9(true, true, true),
    };
    let absent_hints = wrapper_with_open_editor(no_hints_callback_get_extension);
    assert!(absent_hints.editor_can_resize());
    assert_eq!(AudioPlugin::editor_aspect_ratio(&absent_hints), None);
}

/// A window dragged to a display of another density has to tell the editor,
/// and then find out what the editor became: the plugin lays itself out
/// again, and the window it sits in has to follow it.
///
/// The two sides speak different units. On win32 and x11 the editor states
/// physical pixels, so an editor that doubles at a 2.0 scale is drawing the
/// same window at twice the density — and a host that passed that number
/// straight to its logical window seam would double the window instead,
/// leaving the editor in the corner of a window four times its area.
#[test]
fn a_display_scale_change_restates_the_scale_and_resizes_the_window_to_what_it_produced() {
    let _guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let mut wrapper = wrapper_with_open_editor(resizable_get_extension);

    let granted = wrapper
        .apply_editor_content_scale(2.0)
        .expect("an open editor must accept the scale of the display it moved to");

    let physical_pixels = ClapWrapper::scale_applies_to(ClapWrapper::platform_api());
    // cocoa states logical sizes that already carry the OS scale, so it is
    // told nothing and lays out nothing again.
    let stated_by_plugin = if physical_pixels {
        (1280, 960)
    } else {
        UNSCALED_EDITOR
    };
    assert_eq!(
        *STATED_EDITOR_SIZE.lock().unwrap(),
        stated_by_plugin,
        "the plugin lays itself out in its own units, got: {:?}",
        editor_steps()
    );
    assert_eq!(
        granted,
        UNSCALED_EDITOR,
        "the window keeps its logical size on every platform: a denser display \
             redraws the editor, it does not grow the window, got: {:?}",
        editor_steps()
    );
    assert_eq!(
        editor_steps().last(),
        Some(&format!(
            "window({}x{})",
            UNSCALED_EDITOR.0, UNSCALED_EDITOR.1
        )),
        "the window must end at the logical size the re-scaled editor states"
    );
    assert_eq!(
        wrapper.editor_content_scale, 2.0,
        "the scale is kept, so an editor reopened on that display opens at it"
    );
}

/// The host chooses in the units its window seam speaks, and gui.h states
/// the plugin's in physical pixels for win32 and x11. A host that skips the
/// conversion asks a plugin on a 2.0 display for half the size the user
/// dragged to, and then sizes the window to twice what the plugin granted.
#[test]
fn a_host_resize_crosses_the_seam_in_the_units_each_side_speaks() {
    let _guard = EDITOR_RESIZE_TEST_LOCK.lock().unwrap();
    let mut wrapper = wrapper_with_open_editor(resizable_get_extension);
    wrapper.set_editor_content_scale(2.0);
    EDITOR_RESIZE_TRACE.lock().unwrap().clear();

    let granted = wrapper
        .request_editor_size(500, 450)
        .expect("a resizable editor must accept an adjusted size");

    // `quantising_adjust_size` answers 800x600 in the plugin's own units,
    // whatever it was asked for.
    let physical_pixels = ClapWrapper::scale_applies_to(ClapWrapper::platform_api());
    let asked = if physical_pixels {
        "adjust_size(1000x900)"
    } else {
        "adjust_size(500x450)"
    };
    let expected = if physical_pixels {
        (400, 300)
    } else {
        (800, 600)
    };
    assert_eq!(
        granted, expected,
        "the seam must report the adjusted size in the window's units"
    );
    assert_eq!(
        editor_steps(),
        [
            asked.to_string(),
            format!("window({}x{})", expected.0, expected.1),
            "set_size(800x600)".to_string()
        ],
        "the plugin is asked and told in its units, and the window moved in the seam's"
    );
}
