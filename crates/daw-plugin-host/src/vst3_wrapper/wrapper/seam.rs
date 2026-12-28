//! The format-neutral seams implemented by the VST3 wrapper.

use super::*;

impl AudioPlugin for Vst3Wrapper {
    fn process(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        self.stage_midi(&[]);
        self.process_block(inputs, outputs, num_samples, &[], None);
    }

    /// Write a parameter the way VST3 requires a host to: the controller is told
    /// so its editor and its value formatting agree, and the same write is queued
    /// for the processor, which never hears from the controller directly.
    fn set_parameter(&mut self, param_id: u32, value: f64) {
        if !value.is_finite() {
            return;
        }
        let clamped = value.clamp(0.0, 1.0);
        if let Some(controller) = self.instance.controller() {
            // SAFETY: control path only; the controller is live.
            unsafe {
                controller.setParamNormalized(param_id, clamped);
            }
        }
        self.instance
            .host
            .state
            .queue_host_parameter_write(param_id, clamped);
        // Newer than any value a failed call left waiting.
        self.failed_writes.discard(param_id);
        self.flush_parameters_while_idle();
    }

    /// The controller's parameter list, and the control-path visit the rest of
    /// this backend's deferred work rides on.
    ///
    /// The plugin's halves talk through host-owned proxies that park every
    /// message, so something on the control path has to hand them on. This is
    /// the call the runtime owner already makes there, and doing it here is what
    /// keeps the deferral from being a queue nobody drains.
    ///
    /// It is also what `kParamValuesChanged` and `kParamTitlesChanged` were
    /// asking for — a re-read of the whole list — so those flags are cleared
    /// here, by the call that satisfies them.
    fn get_parameters(&self) -> Vec<PluginParameter> {
        self.deliver_deferred_messages();
        self.instance.host.state.take_parameter_values_dirty();
        self.instance.host.state.take_parameter_titles_dirty();
        self.instance
            .controller()
            .map(read_parameters)
            .unwrap_or_default()
    }

    fn parameter_value_text(&self, param_id: u32, value: f64) -> Option<String> {
        self.instance
            .controller()
            .and_then(|controller| read_parameter_text(controller, param_id, value))
    }

    /// Both chunks, or the plugin's refusal.
    ///
    /// A component that could not produce its state has not produced *empty*
    /// state, and a container built out of that refusal looks exactly like a
    /// valid save — which then overwrites the last good one in the project file.
    /// The controller's own chunk stays tolerant: `getState` answering
    /// `kNotImplemented` is ordinary for a controller with nothing to persist.
    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        let component = read_chunk(|stream| {
            // SAFETY: control path only; the component is live.
            unsafe { self.instance.component().getState(stream) }
        })
        .ok_or_else(|| Vst3Error::ProcessorStateUnreported {
            name: self.instance.name().to_string(),
        })?;

        let controller = self
            .instance
            .controller()
            .filter(|_| !self.instance.controller_is_component)
            .and_then(|controller| {
                read_chunk(|stream| {
                    // SAFETY: control path only; the controller is live.
                    unsafe { controller.getState(stream) }
                })
            })
            .unwrap_or_default();
        Ok(encode_state(&component, &controller))
    }

    /// Restore both chunks in the order VST3 requires: the processor first, then
    /// the controller's *view* of that same processor state, then the
    /// controller's own editor state. Skipping `setComponentState` leaves an
    /// editor showing the values of the session before the load.
    ///
    /// The component's answer decides the result: a processor that refused the
    /// saved state is running on something else, and reporting success would
    /// tell the project it reloaded when it did not. The controller's two
    /// entry points stay tolerant, because `kNotImplemented` is the ordinary
    /// answer from a combined class that already took the same bytes.
    ///
    /// Once the processor has taken the state, every parameter write still
    /// waiting for a block predates it and is dropped; a refused load keeps
    /// them, because the processor is still running on what they were for.
    fn set_state(&mut self, state: &[u8]) -> Result<(), PluginError> {
        self.set_state_with_controller_acceptance(state).map(|_| ())
    }

    fn get_name(&self) -> &str {
        self.instance.name()
    }

    /// The plugin's own event bus declaration, not an assumption. A VST3 effect
    /// with no event input must not be handed note events.
    fn accepts_midi(&self) -> bool {
        self.accepts_midi
    }

    fn has_gui(&self) -> bool {
        self.has_editor()
    }

    fn open_gui(&mut self, handle_ptr: *mut c_void) -> Result<(u32, u32), PluginError> {
        let size = self.open_editor(handle_ptr)?;
        Ok((size.width, size.height))
    }

    fn close_gui(&mut self) {
        self.close_editor();
    }

    fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        self.editor_window = Some(resize);
    }

    fn set_editor_content_scale(&mut self, scale: f64) {
        self.editor_scale = scale;
    }

    fn editor_can_resize(&self) -> bool {
        self.editor.as_ref().is_some_and(Vst3Editor::can_resize)
    }

    fn request_editor_size(&mut self, width: u32, height: u32) -> Result<(u32, u32), PluginError> {
        let granted = self
            .open_editor_or_refuse()?
            .request_size(EditorSize { width, height })
            .map_err(Vst3Error::from)?;
        Ok((granted.width, granted.height))
    }

    /// The stated scale is kept as well as applied: an editor closed and
    /// reopened on the display it was moved to must open at the scale it is on,
    /// not at the one it was created under.
    fn apply_editor_content_scale(&mut self, scale: f64) -> Result<(u32, u32), PluginError> {
        self.editor_scale = scale;
        let granted = self
            .open_editor_or_refuse()?
            .apply_content_scale(scale)
            .map_err(Vst3Error::from)?;
        Ok((granted.width, granted.height))
    }

    /// Read and clear the "plugin state changed" signal its editor raised
    /// through `IComponentHandler2::setDirty`. The control path turns it into
    /// the project-level dirty mark.
    fn take_state_dirty(&mut self) -> bool {
        self.instance.host.state.take_state_dirty()
    }

    /// Hand the controller what the processor reported since the last visit.
    ///
    /// VST3 keeps the processor and the controller apart, so a meter or a
    /// value the processor's own modulation moved reaches the editor only
    /// through the host; this is the control-path half of
    /// [`Vst3HostState::record_processor_output`], answered on the same hint
    /// and the same drain tick a CLAP flush request is.
    fn flush_parameters_off_audio_thread(&mut self) -> bool {
        self.controller_cohort = None;
        let Some(controller) = self.instance.controller() else {
            return false;
        };
        let state = &self.instance.host.state;
        let queue = state.parameter_event_queue();
        let source_before = queue.vst3_quiescent_cut();
        let previous_report_cut = self.last_drained_report_cut;
        let report_before = state.controller_report_cut();
        let roster_before = queue.vst3_roster_revision();
        let refresh_before = state.re_read_is_pending() || state.component_restart_pending();
        let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
        let mut ordinals = [None; MAX_PARAMETER_GESTURES];
        let drained = state.drain_controller_updates_with_ordinals(&mut updates, &mut ordinals);
        let mut targets = [Vst3ForwardedTarget::default(); MAX_PARAMETER_GESTURES];
        for (index, update) in updates[..drained].iter().enumerate() {
            // SAFETY: control path, under the caller's exclusive access; the
            // controller is live and the id is one the processor reported.
            let accepted = unsafe { controller.setParamNormalized(update.param_id, update.value) }
                == kResultOk;
            targets[index] = Vst3ForwardedTarget {
                param_id: update.param_id,
                report_ordinal: ordinals[index],
                known_read_only: self
                    .read_only_parameters
                    .binary_search(&update.param_id)
                    .is_ok(),
                accepted,
            };
        }
        let report_after = state.controller_report_cut();
        self.last_drained_report_cut =
            if report_before == report_after && !state.has_pending_controller_updates() {
                report_after
            } else {
                None
            };
        if drained != 0 {
            let complete = source_before.is_some()
                && source_before == queue.vst3_quiescent_cut()
                && report_before.is_some()
                && report_before == report_after
                && roster_before.is_some()
                && roster_before == queue.vst3_roster_revision()
                && !refresh_before
                && !state.re_read_is_pending()
                && !state.component_restart_pending()
                && targets[..drained]
                    .iter()
                    .all(|target| target.accepted && target.report_ordinal.is_some());
            self.controller_cohort = Some(Vst3ControllerCohort {
                source_cut: source_before,
                previous_report_cut,
                report_cut: report_before,
                roster_revision: roster_before,
                targets,
                target_count: drained,
                complete,
            });
        }
        drained > 0
    }

    fn take_parameters_rescan(&mut self) -> bool {
        self.instance.host.state.take_parameters_rescan()
    }

    fn parameter_event_queue(&self) -> Option<Arc<PluginParameterEventQueue>> {
        Some(Vst3Wrapper::parameter_event_queue(self))
    }
}

impl Vst3Wrapper {
    pub fn take_controller_report_cohort(&mut self) -> Option<Vst3ControllerCohort> {
        self.controller_cohort.take()
    }
}

impl HostedPluginRuntime for Vst3Wrapper {
    fn is_activated(&self) -> bool {
        self.activated
    }

    fn audio_ports(&self) -> Result<&[AudioPort], AudioPortLayoutUnavailable> {
        if self.activated && self.layout_refusal.is_none() {
            self.audio_ports.as_deref().map_err(|reason| *reason)
        } else {
            Err(AudioPortLayoutUnavailable::Inactive)
        }
    }

    fn processing_gate(&self) -> Arc<ProcessingGate> {
        Arc::clone(&self.processing)
    }

    /// **Audio thread only.** The processing thread is where the engine's
    /// intent to start or stop lands; the control path enters the processing
    /// state only around an idle flush (see the module note).
    ///
    /// A plugin that keeps refusing to start is asked a bounded number of times
    /// and then left alone. Retrying on every block spends an unbounded number of
    /// vendor calls on the audio thread for an answer that has not changed, and
    /// the block passes through either way. The bound is per start request: a
    /// stop and a later start — a cancelled unload, a recovery, a latency
    /// re-setup — ask again, even when no block ran between them.
    fn sync_processing_state(&mut self) {
        let wants = self.processing.wants_processing();
        if wants == self.processing.is_processing() {
            return;
        }

        let Some(processor) = &self.processor else {
            return;
        };

        if !wants {
            // SAFETY: the processor is live and the component is active.
            unsafe { processor.setProcessing(0) };
            self.processing.mark_stopped();
            self.processing_start_refusals = 0;
            return;
        }

        let start_request = self.processing.start_request();
        if start_request != self.refused_start_request {
            self.refused_start_request = start_request;
            self.processing_start_refusals = 0;
        }
        if self.processing_start_refusals >= MAX_PROCESSING_START_REFUSALS {
            return;
        }

        // SAFETY: the processor is live and the component is active.
        if entered_processing(unsafe { processor.setProcessing(1) }) {
            self.processing.mark_started();
            self.processing_start_refusals = 0;
            if self.start_refusal_signalled {
                // A refused start has now succeeded: the slot is served again.
                self.start_refusal_signalled = false;
                signal_pending_service_change();
            }
            return;
        }
        self.processing_start_refusals += 1;
    }

    /// Show the plugin's editor a value the host wrote. Control path only.
    ///
    /// Only `setParamNormalized`: the processor is already being told through the
    /// audio thread's own parameter queue, and recording this as a plugin-side
    /// gesture would send the host's own write back around a second time.
    fn apply_host_parameter_write_to_editor(&mut self, param_id: u32, value: f64) {
        if !value.is_finite() {
            return;
        }
        let Some(controller) = self.instance.controller() else {
            return;
        };
        // SAFETY: control path only; the controller is live.
        unsafe {
            controller.setParamNormalized(param_id, value.clamp(0.0, 1.0));
        }
    }

    fn set_transport(&mut self, transport: HostTransport) {
        fill_process_context(&mut self.process_context, transport, self.sample_rate);
        self.has_transport = true;
    }

    fn process_with_parameter_updates(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.stage_midi(&[]);
        self.process_block(inputs, outputs, num_samples, parameter_updates, None);
    }

    fn process_with_midi_and_parameters(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.stage_midi(midi_events);
        self.process_block(inputs, outputs, num_samples, parameter_updates, None);
    }

    fn process_with_detector(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        detector: Option<(HostedDetectorBinding, &[f32])>,
    ) {
        self.stage_midi(midi_events);
        self.process_block(inputs, outputs, num_samples, parameter_updates, detector);
    }

    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError> {
        self.report_plugin_observations();
        self.deliver_deferred_messages();

        if !self.instance.host.state.take_latency_dirty() {
            return Ok(None);
        }

        let mut latency = self.reactivate_for_latency()?;

        // A flag raised *during* that cycle is ambiguous — the plugin may have
        // re-flagged from inside its own activation, or an independent
        // `restartComponent` may have landed — and only a further cycle can
        // report the latency of the second case. Re-querying wastes a cycle;
        // clearing blindly loses a change silently and for a long time.
        for _ in 1..MAX_LATENCY_REQUERY_PASSES {
            if !self.instance.host.state.take_latency_dirty() {
                return Ok(Some(latency));
            }
            latency = self.reactivate_for_latency()?;
        }

        if self.instance.host.state.take_latency_dirty() {
            eprintln!(
                "[VST3] '{}' re-flagged a latency change on all {} re-query passes; \
                 reporting the last value read and dropping the flag",
                self.instance.name(),
                MAX_LATENCY_REQUERY_PASSES
            );
        }
        Ok(Some(latency))
    }

    fn latency_ms(&self) -> f64 {
        if self.sample_rate <= 0.0 {
            return 0.0;
        }
        f64::from(self.latency_samples()) / self.sample_rate * 1000.0
    }

    fn latency_samples(&self) -> u32 {
        if !self.activated {
            return 0;
        }
        let Some(processor) = &self.processor else {
            return 0;
        };
        // SAFETY: control path only; the component is active, which is the only
        // state in which VST3 defines this value.
        unsafe { processor.getLatencySamples() }
    }

    fn tail_samples(&self) -> u32 {
        let Some(processor) = &self.processor else {
            return 0;
        };
        // SAFETY: control path only; the processor is live. Unlike
        // `getLatencySamples`, VST3 places no activation precondition on this
        // one, so it is not gated on `activated`.
        unsafe { processor.getTailSamples() }
    }

    fn apply_component_restart(&mut self) -> Result<bool, PluginError> {
        Ok(Vst3Wrapper::apply_component_restart(self)?)
    }

    fn re_read_controller(&mut self) {
        Vst3Wrapper::re_read_controller(self)
    }

    fn controller_re_read_pending(&self) -> bool {
        self.instance.host.state.re_read_is_pending()
    }

    fn report_plugin_observations(&mut self) {
        Vst3Wrapper::report_plugin_observations(self)
    }

    fn has_failed_a_process_call(&self) -> bool {
        self.process_refused
    }

    /// A slot out of service on a refused layout passes its blocks through
    /// unprocessed exactly as a refused start does.
    fn has_passed_a_block_unprocessed(&self) -> bool {
        self.processing_start_refused || self.layout_refusal.is_some()
    }

    fn take_service_change(&mut self) -> Option<ServiceChange> {
        // A requested stop is not a refusal, and ends the one found before it.
        if !self.processing.wants_processing() {
            self.start_refusal_signalled = false;
        }
        let current = self.out_of_service_reason();
        let change = ServiceChange::between(&self.published_out_of_service, &current)?;
        self.published_out_of_service = current;
        Some(change)
    }
}

impl Vst3Wrapper {
    /// Apply state once and report whether the controller accepted its state.
    pub fn set_state_with_controller_acceptance(
        &mut self,
        state: &[u8],
    ) -> Result<bool, PluginError> {
        let (component, controller_chunk) = decode_state(state)?;
        let restored = write_chunk(&component, |stream| {
            // SAFETY: control path only; the component is live.
            unsafe { self.instance.component().setState(stream) }
        });
        if restored != kResultOk {
            return Err(Vst3Error::ProcessorStateRefused {
                name: self.instance.name().to_string(),
            }
            .into());
        }
        self.instance.host.state.discard_parameter_edits();
        self.failed_writes.clear();
        let Some(controller) = self.instance.controller() else {
            return Ok(false);
        };
        let component_accepted = write_chunk(&component, |stream| {
            // SAFETY: control path only; the controller is live.
            unsafe { controller.setComponentState(stream) }
        }) == kResultOk;
        let controller_accepted = if controller_chunk.is_empty() {
            true
        } else {
            write_chunk(&controller_chunk, |stream| {
                // SAFETY: control path only; the controller is live.
                unsafe { controller.setState(stream) }
            }) == kResultOk
        };
        Ok(component_accepted && controller_accepted)
    }

    /// A pending processor report may still replace the controller reading.
    pub fn has_pending_controller_updates(&self) -> bool {
        self.instance.host.state.has_pending_controller_updates()
    }
}
