use vst3::Steinberg::{FIDString, ViewRect};

/// The scale a host states when the shell could not measure a usable one.
///
/// A VST3 editor that is never told a scale on Windows or X11 lays itself out
/// against whatever it last assumed, so the host states something; one is the
/// only value that is never wrong by construction, because it converts nothing.
const FALLBACK_CONTENT_SCALE: f64 = 1.0;

/// Why a Wayland session cannot host a VST3 editor here.
///
/// Named interfaces rather than a shrug: the format has a Wayland embedding path
/// and it runs entirely through host objects this host does not implement, so a
/// reader can tell what would have to be built.
const WAYLAND_REFUSAL: &str = "[VST3] this is a Wayland session with no X server behind it, and \
                               Sourdaw's editor host implements neither IWaylandHost nor \
                               IWaylandFrame, so a VST3 editor cannot be embedded";

/// One editor's size, in whatever unit this platform's `ViewRect` speaks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EditorSize {
    pub width: u32,
    pub height: u32,
}

impl EditorSize {
    /// The size a `ViewRect` describes, or `None` when it describes no area at
    /// all. A zero or inverted rect is a plugin answer the host cannot size a
    /// window from, and guessing one would put an editor behind a window of the
    /// wrong shape.
    pub(super) fn from_rect(rect: &ViewRect) -> Option<Self> {
        let width = rect.right.checked_sub(rect.left)?;
        let height = rect.bottom.checked_sub(rect.top)?;
        if width <= 0 || height <= 0 {
            return None;
        }
        Some(Self {
            width: width as u32,
            height: height as u32,
        })
    }

    pub(super) fn to_rect(self) -> ViewRect {
        ViewRect {
            left: 0,
            top: 0,
            right: i32::try_from(self.width).unwrap_or(i32::MAX),
            bottom: i32::try_from(self.height).unwrap_or(i32::MAX),
        }
    }

    pub(super) fn has_area(self) -> bool {
        self.width > 0 && self.height > 0
    }

    /// This size scaled by `factor`, rounded, and never scaled away to nothing:
    /// a window of zero extent is not a smaller editor, it is no editor.
    fn scaled(self, factor: f64) -> Self {
        let convert = |value: u32| {
            (f64::from(value) * factor)
                .round()
                .clamp(1.0, f64::from(u32::MAX)) as u32
        };
        Self {
            width: convert(self.width),
            height: convert(self.height),
        }
    }

    /// A size a view stated, in the logical units the window seam sizes in.
    pub(super) fn to_logical(self, view_units_per_logical: f64) -> Self {
        self.scaled(1.0 / view_units_per_logical)
    }

    /// A size the host holds, in the units this platform's `ViewRect` speaks.
    pub(super) fn to_view_units(self, view_units_per_logical: f64) -> Self {
        self.scaled(view_units_per_logical)
    }
}

/// How many `ViewRect` units one logical window unit is worth on this platform.
///
/// One on macOS whatever the display reports: `ViewRect` there is already in the
/// logical points the window seam sizes in, and dividing by the backing scale
/// would halve every editor on a Retina display. On Windows and X11 the rect is
/// physical pixels, so the display's own scale is the conversion — and the same
/// number is what the view is told through
/// [`IPlugViewContentScaleSupport`](vst3::Steinberg::IPlugViewContentScaleSupport).
///
/// A scale the shell could not measure — zero, negative, or not finite — falls
/// back to converting nothing rather than destroying every size that crosses.
pub(super) fn view_units_per_logical_unit(scale_factor: f64) -> f64 {
    if !platform_states_content_scale() {
        return 1.0;
    }
    if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        FALLBACK_CONTENT_SCALE
    }
}

/// The windowing session the DAW is running under, as far as embedding an editor
/// is concerned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorSession {
    /// A session whose native window handle names something this host can
    /// embed a view into: an `NSView`, an `HWND`, or an X11 window id.
    Embeddable,
    /// A Wayland session with no X server behind it, so there is no X11 window
    /// id to embed into and no `IWaylandHost` to embed the other way.
    WaylandWithoutXServer,
}

impl EditorSession {
    /// What the environment says this session is.
    ///
    /// `XDG_SESSION_TYPE` alone is not the answer: a Wayland session that runs
    /// XWayland still exports a working `DISPLAY`, the shell still creates an
    /// X11 window, and the X11 embedding path works exactly as it does under a
    /// bare X server. Refusing on the session type alone would turn every
    /// XWayland session into a DAW with no plugin editors.
    pub fn current() -> Self {
        Self::of(
            std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
            std::env::var("DISPLAY").ok().as_deref(),
        )
    }

    fn of(session_type: Option<&str>, x_display: Option<&str>) -> Self {
        let wayland = session_type.is_some_and(|value| value.eq_ignore_ascii_case("wayland"));
        let x_server = x_display.is_some_and(|value| !value.is_empty());
        if wayland && !x_server {
            return Self::WaylandWithoutXServer;
        }
        Self::Embeddable
    }

    pub(super) fn refusal(self) -> Option<&'static str> {
        match self {
            Self::Embeddable => None,
            Self::WaylandWithoutXServer => Some(WAYLAND_REFUSAL),
        }
    }
}

/// The platform string a view is asked about and attached with.
///
/// One per windowing system, and the set is closed: a platform not named here
/// has no embedding path at all, and refusing is better than attaching a view
/// with a type string that names somebody else's window kind.
pub(super) fn platform_view_type() -> Option<FIDString> {
    #[cfg(target_os = "macos")]
    {
        Some(vst3::Steinberg::kPlatformTypeNSView)
    }
    #[cfg(target_os = "windows")]
    {
        Some(vst3::Steinberg::kPlatformTypeHWND)
    }
    #[cfg(target_os = "linux")]
    {
        Some(vst3::Steinberg::kPlatformTypeX11EmbedWindowID)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        None
    }
}

/// Whether this platform states `ViewRect` in physical pixels, and therefore
/// needs to be told the scale it is running at.
pub(crate) fn platform_states_content_scale() -> bool {
    states_content_scale(std::env::consts::OS)
}

/// The rule behind that answer, as a table an operating system is looked up in.
///
/// Written for a named platform rather than compiled for this one so that the
/// whole table is observable wherever the tests run: a `cfg!` here would make
/// every check of it re-derive the answer it is meant to pin, and the two
/// branches nobody builds would never be read at all.
fn states_content_scale(operating_system: &str) -> bool {
    matches!(operating_system, "windows" | "linux")
}

#[cfg(test)]
mod tests;
