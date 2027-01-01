use super::*;

/// A bare X server session embeds through `kPlatformTypeX11EmbedWindowID`
/// like any other X11 host.
#[test]
fn an_x11_session_can_host_an_editor() {
    assert_eq!(
        EditorSession::of(Some("x11"), Some(":0")),
        EditorSession::Embeddable
    );
}

/// XWayland is the common case, and it is an X server: the shell's window
/// still has an X11 id and the view still embeds into it. Refusing on the
/// session type alone would leave every XWayland user with no editors.
#[test]
fn a_wayland_session_running_xwayland_can_still_host_an_editor() {
    assert_eq!(
        EditorSession::of(Some("wayland"), Some(":0")),
        EditorSession::Embeddable
    );
}

/// Without an X server there is no window id to embed into, and the format's
/// own Wayland path needs host objects this host does not implement. The
/// refusal has to say which ones, or nobody can tell what would fix it.
#[test]
fn a_wayland_session_with_no_x_server_is_refused_by_naming_the_missing_host_interfaces() {
    let session = EditorSession::of(Some("wayland"), None);

    assert_eq!(session, EditorSession::WaylandWithoutXServer);
    let refusal = session
        .refusal()
        .expect("a Wayland session must be refused");
    assert!(
        refusal.contains("IWaylandHost"),
        "the refusal must name the missing host interface, got: {refusal}"
    );
    assert!(
        refusal.contains("IWaylandFrame"),
        "the refusal must name the missing frame interface, got: {refusal}"
    );
}

/// An empty `DISPLAY` is not an X server. Treating it as one would attach a
/// view to a window id that does not exist.
#[test]
fn an_empty_display_is_not_an_x_server() {
    assert_eq!(
        EditorSession::of(Some("wayland"), Some("")),
        EditorSession::WaylandWithoutXServer
    );
}

/// A rect with no area cannot size a window, and the host must say so rather
/// than invent one.
#[test]
fn a_view_rect_with_no_area_describes_no_editor_size() {
    assert_eq!(
        EditorSize::from_rect(&ViewRect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 400
        }),
        None
    );
    assert_eq!(
        EditorSize::from_rect(&ViewRect {
            left: 10,
            top: 10,
            right: 5,
            bottom: 400
        }),
        None
    );
}

/// On the platforms whose `ViewRect` is physical pixels, a view's own size
/// is twice the window's on a 2x display. A host that hands that number
/// straight to a window seam that speaks logical units opens an editor at
/// double size with the plugin drawing in a quarter of it.
#[test]
fn a_physical_pixel_size_converts_both_ways_across_the_window_seam() {
    let view_size = EditorSize {
        width: 1600,
        height: 1200,
    };
    let window_size = EditorSize {
        width: 800,
        height: 600,
    };

    assert_eq!(view_size.to_logical(2.0), window_size);
    assert_eq!(window_size.to_view_units(2.0), view_size);
}

/// Fractional scales are the common Windows case (125%, 150%), and they do
/// not divide evenly. Rounding is the only answer a window can take, and a
/// size must never round away to nothing.
#[test]
fn a_fractional_scale_rounds_rather_than_truncating_or_vanishing() {
    assert_eq!(
        EditorSize {
            width: 1001,
            height: 751
        }
        .to_logical(1.25),
        EditorSize {
            width: 801,
            height: 601
        }
    );
    assert_eq!(
        EditorSize {
            width: 1,
            height: 1
        }
        .to_logical(100.0),
        EditorSize {
            width: 1,
            height: 1
        }
    );
}

/// macOS states `ViewRect` in the same logical points the window seam sizes
/// in, so converting there would halve every editor on a Retina display.
/// Windows and X11 state physical pixels, and the display's scale is the
/// conversion.
#[test]
fn only_the_platforms_whose_view_rect_is_physical_convert_by_the_display_scale() {
    let expected = if platform_states_content_scale() {
        2.0
    } else {
        1.0
    };

    assert_eq!(view_units_per_logical_unit(2.0), expected);
}

/// The per-platform truth table behind every conversion in this file, read
/// on whatever platform the tests run on.
///
/// The VST3 SDK states `ViewRect` in physical pixels on Windows and X11 and
/// in logical points on macOS, and `IPlugViewContentScaleSupport` exists for
/// exactly the platforms of the first kind. One wrong entry either halves
/// every editor on a Retina display or leaves a Windows editor drawing at a
/// quarter of its window.
#[test]
fn the_view_rect_is_physical_on_windows_and_x11_and_logical_everywhere_else() {
    for physical in ["windows", "linux"] {
        assert!(states_content_scale(physical), "{physical}");
    }
    for logical in ["macos", "ios", "freebsd"] {
        assert!(!states_content_scale(logical), "{logical}");
    }
    assert_eq!(
        platform_states_content_scale(),
        states_content_scale(std::env::consts::OS),
        "the live gate must be that table read for this platform, not a second copy of it"
    );
}

/// A scale the shell could not measure must convert nothing. Dividing by
/// zero or by a NaN destroys every size that crosses the seam.
#[test]
fn a_scale_the_shell_could_not_measure_converts_nothing() {
    for unusable in [0.0, -2.0, f64::NAN, f64::INFINITY] {
        assert_eq!(view_units_per_logical_unit(unusable), 1.0);
    }
}

/// A `ViewRect` is a rectangle, not an origin and a size: an editor placed
/// away from the origin is still only as wide as the rect it occupies.
#[test]
fn an_editor_size_is_the_extent_of_its_view_rect() {
    assert_eq!(
        EditorSize::from_rect(&ViewRect {
            left: 20,
            top: 30,
            right: 820,
            bottom: 630
        }),
        Some(EditorSize {
            width: 800,
            height: 600
        })
    );
}
