//! The plugin-generated parameter event value and the compile-time proof it
//! needs no drop glue.

const _: () = assert!(!std::mem::needs_drop::<PluginParameterEvent>());

/// How many plugin-generated events one instance holds between drains.
///
/// A power of two so the ring indexes with a mask: the producer runs on the
/// audio thread, where an integer division is a cost with no reason to exist.
///
/// Sized far above what a real plugin produces. The drain runs at
/// [`crate::parameter_events`]'s consumer interval and one editor gesture emits
/// at UI rate, so a full ride between two drains is a handful of events. A
/// queue this deep going full means the plugin is emitting pathologically, and
/// that case is reported rather than hidden — see [`crate::parameter_events::PluginParameterEventQueue::push`].
pub const PARAMETER_EVENT_CAPACITY: usize = 512;

/// What one plugin-generated event says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PluginParameterEventKind {
    /// The plugin opened an edit. Every value until the matching end belongs to
    /// one continuous user gesture — a knob held, not a knob nudged.
    GestureBegin,
    /// The plugin's own value for this parameter changed.
    Value,
    /// The plugin closed the edit it opened.
    GestureEnd,
}

/// One thing a plugin reported about one of its parameters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PluginParameterEvent {
    /// The plugin's own parameter id, the same number `get_parameters` reports.
    pub param_id: u32,
    pub kind: PluginParameterEventKind,
    /// The value the plugin reported, in the plugin's own units.
    ///
    /// Meaningful only for [`PluginParameterEventKind::Value`]. A gesture
    /// boundary carries an identity and no value, and reads `0.0` here rather
    /// than repeating a value the plugin never stated at that boundary.
    pub value: f64,
    /// Qualified only by a VST3 component-handler callback, never a processor report.
    pub editor: bool,
    /// A loss-terminated gesture cannot be committed as a deliberate release.
    pub cancelled: bool,
}

impl PluginParameterEvent {
    pub const fn from_editor(mut self) -> Self {
        self.editor = true;
        self
    }

    pub const fn gesture_cancel(param_id: u32) -> Self {
        let mut event = Self::gesture_end(param_id);
        event.cancelled = true;
        event
    }

    pub const fn value(param_id: u32, value: f64) -> Self {
        Self {
            param_id,
            kind: PluginParameterEventKind::Value,
            value,
            editor: false,
            cancelled: false,
        }
    }

    pub const fn gesture_begin(param_id: u32) -> Self {
        Self {
            param_id,
            kind: PluginParameterEventKind::GestureBegin,
            value: 0.0,
            editor: false,
            cancelled: false,
        }
    }

    pub const fn gesture_end(param_id: u32) -> Self {
        Self {
            param_id,
            kind: PluginParameterEventKind::GestureEnd,
            value: 0.0,
            editor: false,
            cancelled: false,
        }
    }
}
