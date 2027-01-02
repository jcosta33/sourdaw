use super::*;

impl AudioPlugin for HostedRuntime {
    fn process(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        delegate!(self, backend => backend.process(inputs, outputs, num_samples))
    }

    fn set_parameter(&mut self, param_id: u32, value: f64) {
        delegate!(self, backend => backend.set_parameter(param_id, value))
    }

    fn get_parameters(&self) -> Vec<PluginParameter> {
        delegate!(self, backend => backend.get_parameters())
    }

    fn parameter_value_text(&self, param_id: u32, value: f64) -> Option<String> {
        delegate!(self, backend => backend.parameter_value_text(param_id, value))
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        delegate!(self, backend => backend.get_state())
    }

    fn set_state(&mut self, state: &[u8]) -> Result<(), PluginError> {
        delegate!(self, backend => backend.set_state(state))
    }

    fn get_name(&self) -> &str {
        delegate!(self, backend => backend.get_name())
    }

    fn has_gui(&self) -> bool {
        delegate!(self, backend => backend.has_gui())
    }

    fn open_gui(&mut self, handle_ptr: *mut c_void) -> Result<(u32, u32), PluginError> {
        delegate!(self, backend => AudioPlugin::open_gui(backend, handle_ptr))
    }

    fn close_gui(&mut self) {
        delegate!(self, backend => backend.close_gui())
    }

    fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        delegate!(self, backend => backend.set_editor_window_resizer(resize))
    }

    fn set_editor_content_scale(&mut self, scale: f64) {
        delegate!(self, backend => backend.set_editor_content_scale(scale))
    }

    fn editor_can_resize(&self) -> bool {
        delegate!(self, backend => backend.editor_can_resize())
    }

    fn editor_aspect_ratio(&self) -> Option<f64> {
        delegate!(self, backend => backend.editor_aspect_ratio())
    }

    fn request_editor_size(&mut self, width: u32, height: u32) -> Result<(u32, u32), PluginError> {
        delegate!(self, backend => AudioPlugin::request_editor_size(backend, width, height))
    }

    fn apply_editor_content_scale(&mut self, scale: f64) -> Result<(u32, u32), PluginError> {
        delegate!(self, backend => AudioPlugin::apply_editor_content_scale(backend, scale))
    }

    fn apply_pending_editor_resize(&mut self) -> Option<(u32, u32)> {
        delegate!(self, backend => backend.apply_pending_editor_resize())
    }

    fn editor_window_with_pending_resize(&self) -> Option<SharedEditorWindow> {
        delegate!(self, backend => backend.editor_window_with_pending_resize())
    }

    fn set_editor_window(&mut self, window: SharedEditorWindow) {
        delegate!(self, backend => backend.set_editor_window(window))
    }

    fn editor_window_with_pending_asks(&self) -> Option<SharedEditorWindow> {
        delegate!(self, backend => backend.editor_window_with_pending_asks())
    }

    fn take_editor_window_asks(&mut self) -> Option<(EditorWindowAsks, SharedEditorWindow)> {
        delegate!(self, backend => backend.take_editor_window_asks())
    }

    fn answer_editor_window_asks(&mut self, asks: EditorWindowAsks) {
        delegate!(self, backend => backend.answer_editor_window_asks(asks))
    }

    fn take_state_dirty(&mut self) -> bool {
        delegate!(self, backend => backend.take_state_dirty())
    }

    fn take_parameters_rescan(&mut self) -> bool {
        delegate!(self, backend => backend.take_parameters_rescan())
    }

    fn flush_parameters_off_audio_thread(&mut self) -> bool {
        delegate!(self, backend => backend.flush_parameters_off_audio_thread())
    }

    /// Reached through an explicit `AudioPlugin::` path: both backends carry an
    /// inherent method of this name that answers the queue itself, and an
    /// inherent item shadows a trait one.
    fn parameter_event_queue(&self) -> Option<Arc<PluginParameterEventQueue>> {
        delegate!(self, backend => AudioPlugin::parameter_event_queue(backend))
    }

    fn accepts_midi(&self) -> bool {
        delegate!(self, backend => backend.accepts_midi())
    }
}
