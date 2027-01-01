use serde::{Deserialize, Serialize};

/// Wire event name. The renderer's listener mirrors this string verbatim —
/// never rename.
pub const PLUGIN_GUI_CLOSED_EVENT: &str = "plugin-gui-closed";

/// Payload of `plugin-gui-closed`. snake_case on the wire, matching the other
/// plugin DTOs. The label names the one opening the OS closed, so a report
/// that arrives after the next editor has opened cannot be mistaken for that
/// editor's close.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginGuiClosed {
    pub instance_id: String,
    pub window_label: String,
}

/// Which editors a close-all pass closed, and why any others did not.
///
/// Distinct from `PluginUnloadReply`: closing an editor releases no
/// chain entry, so this carries no strip reports, and it is never sent
/// across the desktop IPC boundary — `close_all_plugin_guis` is a denied
/// exit-cascade command, run only from the exit cascade and this module's own
/// tests.
#[derive(Debug, Default, Serialize)]
pub struct PluginGuiCloseReport {
    pub closed_instance_ids: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginGuiInfo {
    pub has_gui: bool,
    pub is_open: bool,
    pub width: u32,
    pub height: u32,
    pub window_label: String,
}

/// The size a plugin granted its editor, which is the size its host window must
/// hold. snake_case on the wire, like the other plugin DTOs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginEditorSize {
    pub width: u32,
    pub height: u32,
}
