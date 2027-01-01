//! `AudioPlugin` and `HostedPluginRuntime` seam implementations for `ClapWrapper`.

use super::error::ClapError;
#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::observe_vendor_call;
use super::host_events::capture_host_write_events;
use super::host_events::single_event_get;
use super::host_events::single_event_size;
use super::host_events::HostWriteCapture;
use super::host_events::NotingHeldReports;
use super::host_events::SingleEventCtx;
use super::host_events::MAX_PARAMETER_EVENTS;
use super::instance::ClapWrapper;
use super::layout::bounded_clap_name;
use super::parameters::clap_step_count;
use super::parameters::CLAP_PARAMETER_TEXT_CAPACITY;
use super::state::ostream_write;
use crate::parameter_events::PluginParameterEventQueue;
use crate::params::PluginParameter;
use crate::traits::AudioPlugin;
use crate::traits::AudioPort;
use crate::traits::AudioPortLayoutUnavailable;
use crate::traits::EditorWindowAsks;
use crate::traits::EditorWindowResizer;
use crate::traits::HostMidiEvent;
use crate::traits::HostParameterUpdate;
use crate::traits::HostTransport;
use crate::traits::HostedPluginRuntime;
use crate::traits::PluginError;
use crate::traits::ProcessingGate;
use crate::traits::ServiceChange;
use crate::traits::SharedEditorWindow;
use clap_sys::events::clap_event_header;
use clap_sys::events::clap_event_param_value;
use clap_sys::events::clap_input_events;
use clap_sys::events::CLAP_CORE_EVENT_SPACE_ID;
use clap_sys::events::CLAP_EVENT_PARAM_VALUE;
use clap_sys::ext::params::clap_param_info;
use clap_sys::ext::params::CLAP_PARAM_IS_AUTOMATABLE;
use clap_sys::ext::params::CLAP_PARAM_IS_ENUM;
use clap_sys::ext::params::CLAP_PARAM_IS_HIDDEN;
use clap_sys::ext::params::CLAP_PARAM_IS_READONLY;
use clap_sys::stream::clap_ostream;
use std::cell::Cell;
use std::ffi::c_void;
use std::mem;
use std::ptr;
use std::sync::Arc;

impl AudioPlugin for ClapWrapper {
    /// Through the event builder even with nothing new to send, so writes held
    /// from a refused block still reach the plugin.
    fn process(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        self.process_with_midi_and_parameters(inputs, outputs, num_samples, &[], &[]);
    }

    fn set_parameter(&mut self, param_id: u32, value: f64) {
        if !value.is_finite() {
            return;
        }

        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            observe_vendor_call(fixture);
            return;
        }

        if self.params_ext.is_null() || self.plugin.is_null() {
            return;
        }

        // SAFETY: non-null (checked above); `params_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let params = unsafe { &*self.params_ext };

        // Build a single param-value event
        let mut ctx = SingleEventCtx {
            event: clap_event_param_value {
                header: clap_event_header {
                    size: mem::size_of::<clap_event_param_value>() as u32,
                    time: 0,
                    space_id: CLAP_CORE_EVENT_SPACE_ID,
                    type_: CLAP_EVENT_PARAM_VALUE,
                    flags: 0,
                },
                param_id,
                cookie: ptr::null_mut(),
                note_id: -1,
                port_index: -1,
                channel: -1,
                key: -1,
                value,
            },
        };

        let input_events = clap_input_events {
            ctx: &mut ctx as *mut SingleEventCtx as *mut c_void,
            size: Some(single_event_size),
            get: Some(single_event_get),
        };

        if let Some(flush) = params.flush {
            // Newer than any value a block left held for this parameter.
            self.held_host_writes.discard(param_id);
            // A parameter whose value depends on the one just written comes
            // back here and is a real change worth capturing. The written
            // parameter's own value is not — see `capture_host_write_events`.
            let mut capture = HostWriteCapture {
                queue: &self.parameter_events,
                written: std::slice::from_ref(&ctx.event),
                moved: Cell::new(0),
                own: [const { Cell::new(None) }; MAX_PARAMETER_EVENTS],
            };
            let captured = capture_host_write_events(&mut capture);
            let mut noting = NotingHeldReports::new(captured, self.held_host_writes.waiting());
            let out_events = noting.list();
            // SAFETY: the extension's `flush`, matched as `Some`, on the live non-null
            // instance; `input_events`, `ctx`, `capture` and `out_events` are stack
            // values that outlive the call, matching what their callbacks dereference.
            unsafe { flush(self.plugin, &input_events, &out_events) };
            let reported_held = noting.reported.get();
            self.held_host_writes.discard_marked(reported_held);
        }
    }

    fn get_parameters(&self) -> Vec<PluginParameter> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            observe_vendor_call(fixture);
            return fixture
                .parameters
                .iter()
                .cloned()
                .map(|parameter| PluginParameter {
                    display_text: None,
                    ..parameter
                })
                .collect();
        }

        if self.params_ext.is_null() || self.plugin.is_null() {
            return vec![];
        }

        // SAFETY: non-null (checked above); `params_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let params = unsafe { &*self.params_ext };
        let count_fn = match params.count {
            Some(f) => f,
            None => return vec![],
        };
        let get_info_fn = match params.get_info {
            Some(f) => f,
            None => return vec![],
        };

        // SAFETY: the extension's `count`, matched as `Some`, on the live non-null
        // instance `self` owns.
        let count = unsafe { count_fn(self.plugin) };
        let mut result = Vec::with_capacity(count as usize);

        for i in 0..count {
            // SAFETY: `clap_param_info` is a C struct of integers, floats, char arrays
            // and a raw pointer, for all of which all-zero bytes are valid.
            let mut info: clap_param_info = unsafe { mem::zeroed() };
            // SAFETY: the extension's `get_info`, matched as `Some`, on the live
            // instance with `i < count` and a live, writable out-parameter.
            if !unsafe { get_info_fn(self.plugin, i, &mut info) } {
                continue;
            }

            // Skip hidden or read-only params
            if info.flags & CLAP_PARAM_IS_HIDDEN != 0 {
                continue;
            }

            // Read the current value
            let mut current_value = info.default_value;
            if let Some(get_value) = params.get_value {
                // SAFETY: the extension's `get_value`, matched as `Some`, on the live
                // instance for an id it just reported, with a live out-parameter.
                unsafe { get_value(self.plugin, info.id, &mut current_value) };
            }

            // The name lives in a fixed-size array the plugin owns; a name
            // that fills every byte without terminating reads past the
            // array the moment it is treated as a C string. A parameter
            // whose name cannot be read within its own bounds is skipped,
            // exactly as one whose `get_info` refused to answer.
            let Some(name) = bounded_clap_name(&info.name) else {
                continue;
            };

            let is_automatable = info.flags & CLAP_PARAM_IS_AUTOMATABLE != 0;
            let is_readonly = info.flags & CLAP_PARAM_IS_READONLY != 0;

            result.push(PluginParameter {
                id: info.id,
                name,
                value: current_value,
                default_value: info.default_value,
                min_value: info.min_value,
                max_value: info.max_value,
                unit: None, // CLAP does not expose units in clap_param_info
                is_automatable: is_automatable && !is_readonly,
                // Text is a plugin callback per parameter; the caller asks for it
                // through `parameter_value_text`, outside whatever gate holds
                // this enumeration.
                display_text: None,
                step_count: clap_step_count(&info),
                is_list: info.flags & CLAP_PARAM_IS_ENUM != 0,
                is_read_only: is_readonly,
            });
        }

        result
    }

    fn parameter_value_text(&self, param_id: u32, value: f64) -> Option<String> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            observe_vendor_call(fixture);
            return fixture
                .parameters
                .iter()
                .find(|parameter| parameter.id == param_id)
                .and_then(|parameter| parameter.display_text.clone());
        }

        if self.params_ext.is_null() || self.plugin.is_null() {
            return None;
        }

        // SAFETY: non-null (checked above); `params_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let params = unsafe { &*self.params_ext };
        let value_to_text = params.value_to_text?;
        let mut buffer = [0 as std::os::raw::c_char; CLAP_PARAMETER_TEXT_CAPACITY];
        // SAFETY: the extension's `value_to_text`, matched as `Some`, on the live
        // instance with a writable buffer of the capacity passed beside it.
        let answered = unsafe {
            value_to_text(
                self.plugin,
                param_id,
                value,
                buffer.as_mut_ptr(),
                CLAP_PARAMETER_TEXT_CAPACITY as u32,
            )
        };
        if !answered {
            return None;
        }
        bounded_clap_name(&buffer).filter(|text| !text.is_empty())
    }

    /// The plugin's saved state, or its refusal to produce one.
    ///
    /// A plugin that implements no state extension has no state, and empty is
    /// the true answer for it. A plugin whose `save` fails has state it would not
    /// give, and answering empty there tells the project it saved when it did
    /// not.
    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_ref() {
            observe_vendor_call(fixture);
            return Ok(fixture.state.clone());
        }

        if self.state_ext.is_null() || self.plugin.is_null() {
            return Ok(vec![]);
        }

        // SAFETY: non-null (checked above); `state_ext` is the plugin's own extension
        // struct from load, valid while the instance `self` owns is alive.
        let state = unsafe { &*self.state_ext };
        let Some(save_fn) = state.save else {
            return Ok(vec![]);
        };

        let mut buffer: Vec<u8> = Vec::new();
        let ostream = clap_ostream {
            ctx: &mut buffer as *mut Vec<u8> as *mut c_void,
            write: Some(ostream_write),
        };

        // SAFETY: the extension's `save`, matched as `Some`, on the live non-null
        // instance; `ostream` and the `buffer` its `ctx` names outlive the call.
        if !unsafe { save_fn(self.plugin, &ostream) } {
            return Err(ClapError::StateSaveRefused {
                name: self.name.clone(),
            }
            .into());
        }
        Ok(buffer)
    }

    /// A loaded state replaces every parameter value, so a write held from
    /// before it would put a stale value back over the loaded one — the same
    /// reason the engine's own pending writes are invalidated by a load.
    fn set_state(&mut self, state_data: &[u8]) -> Result<(), PluginError> {
        self.load_state(state_data)?;
        self.held_host_writes.clear();
        Ok(())
    }

    // The seam's GUI four. Every body below is the inherent method of the same
    // name, reached through an explicit `ClapWrapper::` path: an inherent
    // associated item shadows a trait one, so these forward rather than recurse.
    // Forwarding rather than relocating keeps each unsafe CLAP body byte-for-byte
    // what it was before this trait existed.
    fn get_name(&self) -> &str {
        ClapWrapper::get_name(self)
    }

    fn has_gui(&self) -> bool {
        ClapWrapper::has_gui(self)
    }

    fn open_gui(&mut self, handle_ptr: *mut c_void) -> Result<(u32, u32), PluginError> {
        Ok(ClapWrapper::open_gui(self, handle_ptr)?)
    }

    fn close_gui(&mut self) {
        ClapWrapper::close_gui(self)
    }

    fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        ClapWrapper::set_editor_window_resizer(self, resize)
    }

    fn apply_pending_editor_resize(&mut self) -> Option<(u32, u32)> {
        ClapWrapper::apply_pending_editor_resize(self)
    }

    fn set_editor_window(&mut self, window: SharedEditorWindow) {
        ClapWrapper::set_editor_window(self, window)
    }

    fn editor_window_with_pending_asks(&self) -> Option<SharedEditorWindow> {
        ClapWrapper::editor_window_with_pending_asks(self)
    }

    fn editor_window_with_pending_resize(&self) -> Option<SharedEditorWindow> {
        ClapWrapper::editor_window_with_pending_resize(self)
    }

    fn take_editor_window_asks(&mut self) -> Option<(EditorWindowAsks, SharedEditorWindow)> {
        ClapWrapper::take_editor_window_asks(self)
    }

    fn answer_editor_window_asks(&mut self, asks: EditorWindowAsks) {
        ClapWrapper::answer_editor_window_asks(self, asks)
    }

    fn take_state_dirty(&mut self) -> bool {
        self.host_state.take_state_dirty()
    }

    fn take_parameters_rescan(&mut self) -> bool {
        self.host_state.take_parameters_rescan()
    }

    fn flush_parameters_off_audio_thread(&mut self) -> bool {
        ClapWrapper::flush_parameters_off_audio_thread(self)
    }

    fn parameter_event_queue(&self) -> Option<Arc<PluginParameterEventQueue>> {
        Some(ClapWrapper::parameter_event_queue(self))
    }

    /// The plugin's own answer, from `clap.note-ports`, not the seam's default.
    ///
    /// Read once at load; the note port list may only change while the plugin
    /// is deactivated, and an instance never goes back to deactivated once
    /// loaded.
    ///
    /// This answer is forwarded, not consulted: no engine site routes by it.
    /// The scheduler drains timed notes to every native slot's
    /// `process_with_events` with no capability branch, and `native_bridge`
    /// only stores and forwards the value — so a plugin that declares no note
    /// input (an EQ, an analyzer) is still handed whatever events the engine
    /// drains. The VST3 wrapper is the one wrapper that gates its own event
    /// staging on its bus answer. Routing by this answer is a decision the
    /// engine does not make yet; if it ever does, that behaviour change
    /// belongs with #3124 (#3907).
    fn accepts_midi(&self) -> bool {
        self.accepts_note_events
    }

    /// The display scale the host's editor window runs at, for the next
    /// `open_gui` to hand the plugin via `clap_plugin_gui.set_scale`.
    ///
    /// CLAP's GUI sequence places `set_scale` between `create` and `get_size`,
    /// and the value is the host's to state: a plugin told 1.0 on a 2.0 screen
    /// lays its editor out at half size.
    fn set_editor_content_scale(&mut self, scale: f64) {
        if scale.is_finite() && scale > 0.0 {
            self.editor_content_scale = scale;
        }
    }

    fn editor_can_resize(&self) -> bool {
        ClapWrapper::editor_can_resize(self)
    }

    fn editor_aspect_ratio(&self) -> Option<f64> {
        ClapWrapper::editor_aspect_ratio(self)
    }

    fn request_editor_size(&mut self, width: u32, height: u32) -> Result<(u32, u32), PluginError> {
        Ok(ClapWrapper::request_editor_size(self, width, height)?)
    }

    fn apply_editor_content_scale(&mut self, scale: f64) -> Result<(u32, u32), PluginError> {
        Ok(ClapWrapper::apply_editor_content_scale(self, scale)?)
    }
}

/// CLAP's implementation of the runtime seam. Same forwarding rule as the
/// `AudioPlugin` impl above: the bodies stay in the inherent `impl ClapWrapper`
/// blocks, which is what keeps the RT and control paths textually unchanged.
impl HostedPluginRuntime for ClapWrapper {
    fn is_activated(&self) -> bool {
        ClapWrapper::is_activated(self)
    }

    fn audio_ports(&self) -> Result<&[AudioPort], AudioPortLayoutUnavailable> {
        if self.activated {
            Ok(&self.audio.ports)
        } else {
            Err(AudioPortLayoutUnavailable::Inactive)
        }
    }

    fn processing_gate(&self) -> Arc<ProcessingGate> {
        ClapWrapper::processing_gate(self)
    }

    fn sync_processing_state(&mut self) {
        ClapWrapper::sync_processing_state(self)
    }

    fn set_transport(&mut self, transport: HostTransport) {
        ClapWrapper::set_transport(self, transport)
    }

    fn process_with_parameter_updates(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    ) {
        ClapWrapper::process_with_parameter_updates(
            self,
            inputs,
            outputs,
            num_samples,
            parameter_updates,
        )
    }

    fn process_with_midi_and_parameters(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    ) {
        ClapWrapper::process_with_midi_and_parameters(
            self,
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
        )
    }

    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError> {
        Ok(ClapWrapper::poll_latency_change(self)?)
    }

    fn has_pending_main_thread_callback(&self) -> bool {
        self.host_state.main_thread_callback_pending()
    }

    fn service_main_thread_callback(&mut self) {
        ClapWrapper::service_main_thread_callback(self)
    }

    fn latency_ms(&self) -> f64 {
        ClapWrapper::latency_ms(self)
    }

    fn latency_samples(&self) -> u32 {
        ClapWrapper::latency_samples(self)
    }

    fn tail_samples(&self) -> u32 {
        ClapWrapper::tail_samples(self)
    }

    fn is_tail_active(&self) -> bool {
        ClapWrapper::is_tail_active(self)
    }

    fn take_tail_change(&mut self) -> Option<u32> {
        ClapWrapper::take_tail_change(self)
    }

    fn report_plugin_observations(&mut self) {
        ClapWrapper::report_plugin_observations(self)
    }

    fn has_failed_a_process_call(&self) -> bool {
        self.process_refused
    }

    fn has_passed_a_block_unprocessed(&self) -> bool {
        self.processing_start_refused
    }

    fn take_service_change(&mut self) -> Option<ServiceChange> {
        // A requested stop is not a refusal, and ends the one found before it.
        if !self.processing.wants_processing() {
            self.start_refusal_signalled = false;
        }
        // A found refusal is current only while the plugin is still not in the
        // processing state.
        let refused_now = self.start_refusal_signalled && !self.processing.is_processing();
        let current = refused_now.then(|| {
            // The refused-start path always hands the engine's input back
            // (`copy_inputs_to_outputs`), instrument or not.
            crate::traits::PROCESSING_START_REFUSED_REASON.to_string()
        });
        let change = ServiceChange::between(&self.published_out_of_service, &current)?;
        self.published_out_of_service = current;
        Some(change)
    }
}
