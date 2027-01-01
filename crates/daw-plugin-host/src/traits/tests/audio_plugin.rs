//! The default editor refusals of a backend without an editor.

use crate::params::PluginParameter;
use crate::traits::{AudioPlugin, PluginError};

struct EditorlessPlugin;

impl AudioPlugin for EditorlessPlugin {
    fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}
    fn set_parameter(&mut self, _: u32, _: f64) {}
    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }
    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }
    fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }
}

/// A backend with no editor refuses every editor call with the seam's own
/// variant, and the renderer receives the text it always has.
#[test]
fn a_backend_with_no_editor_refuses_with_the_seams_own_variant() {
    let mut plugin = EditorlessPlugin;

    for refusal in [
        plugin.open_gui(std::ptr::null_mut()),
        plugin.request_editor_size(640, 480),
        plugin.apply_editor_content_scale(2.0),
    ] {
        let refusal = refusal.expect_err("no editor to address");
        assert!(matches!(refusal, PluginError::GuiUnsupported));
        assert_eq!(refusal.to_string(), "Plugin does not support GUI");
    }
}
