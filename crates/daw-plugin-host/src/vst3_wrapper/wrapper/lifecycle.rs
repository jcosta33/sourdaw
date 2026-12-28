//! Construction, activation, accessors, and teardown of the VST3 wrapper.

use super::*;

impl super::Vst3Wrapper {
    pub(crate) fn install_replay_endpoint(
        &mut self,
        endpoint: Option<Arc<Vst3ReplayEndpoint>>,
    ) -> bool {
        self.replay_endpoint = None;
        let Some(endpoint) = endpoint else {
            return false;
        };
        if !Arc::ptr_eq(&self.parameter_event_queue(), &endpoint.queue) {
            return false;
        }
        self.replay_endpoint = Some(endpoint);
        true
    }

    /// Load a bundle, instantiate the class the descriptor names, and activate
    /// it at the given sample rate.
    pub fn new(
        bundle_path: &Path,
        descriptor_id: &str,
        sample_rate: f64,
    ) -> Result<Self, Vst3Error> {
        Self::new_with_mode(
            bundle_path,
            descriptor_id,
            sample_rate,
            ProcessMode::Realtime,
        )
    }

    /// [`Vst3Wrapper::new`], with the process mode the plugin is set up in and
    /// told on every block.
    pub fn new_with_mode(
        bundle_path: &Path,
        descriptor_id: &str,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, Vst3Error> {
        let instance = Vst3Instance::open(bundle_path, descriptor_id)?;
        Self::activated_with_mode(instance, parse_class_id(descriptor_id)?, sample_rate, mode)
    }

    /// Activate an already-instantiated plugin. Separate so a test can build the
    /// instance from an in-process factory.
    pub fn activated(
        instance: Vst3Instance,
        class_id: TUID,
        sample_rate: f64,
    ) -> Result<Self, Vst3Error> {
        Self::activated_with_mode(instance, class_id, sample_rate, ProcessMode::Realtime)
    }

    /// [`Vst3Wrapper::activated`], in the given process mode.
    pub fn activated_with_mode(
        instance: Vst3Instance,
        class_id: TUID,
        sample_rate: f64,
        mode: ProcessMode,
    ) -> Result<Self, Vst3Error> {
        let (output_note_producer, output_notes) = OutputNoteQueue::default_channel();
        let last_drained_report_cut = if instance.host.state.has_pending_controller_updates() {
            None
        } else {
            instance.host.state.controller_report_cut()
        };
        let mut wrapper = Self {
            editor: None,
            processor: None,
            accepts_midi: instance.accepts_midi(),
            is_instrument: instance.is_instrument(),
            instance,
            has_editor: OnceLock::new(),
            editor_window: None,
            editor_scale: DEFAULT_EDITOR_CONTENT_SCALE,
            descriptor_id: format_class_id(&class_id),
            sample_rate,
            process_mode: vst3_process_mode(mode),
            activated: false,
            processing: Arc::new(ProcessingGate::default()),
            input_scratch: Box::new([[0.0; MAX_BUFFER]; CHANNELS]),
            output_scratch: Box::new([[0.0; MAX_BUFFER]; CHANNELS]),
            parameter_changes: ComWrapper::new(HostParameterChanges::new()),
            event_list: ComWrapper::new(HostEventList::new()),
            output_parameter_changes: ComWrapper::new(HostParameterChanges::new()),
            output_events: ComWrapper::new(HostOutputEventList::new()),
            output_note_producer,
            output_notes,
            read_only_parameters: Vec::new(),
            replay_endpoint: None,
            controller_cohort: None,
            last_drained_report_cut,
            process_context: Box::new(empty_process_context(sample_rate)),
            has_transport: false,
            gesture_scratch: Box::new([HostParameterUpdate::default(); MAX_PARAMETER_QUEUES]),
            failed_writes: HeldHostWrites::new(MAX_PARAMETER_GESTURES),
            resent: Box::new([0; MAX_PARAMETER_GESTURES]),
            resent_count: 0,
            midi_controller_assignments: MidiControllerAssignments::none(),
            midi_parameter_scratch: Box::new([(0, 0, 0.0); MAX_MIDI_EVENTS_PER_BLOCK]),
            midi_parameter_count: 0,
            bus_layout: BusLayout::default(),
            input_programme: None,
            detector: None,
            detector_scratch: Box::new([0.0; MAX_BUFFER]),
            output_programme: None,
            audio_ports: Err(AudioPortLayoutUnavailable::Inactive),
            active_input_buses: 0,
            active_output_buses: 0,
            input_bus_buffers: ProcessBusBuffers::default(),
            output_bus_buffers: ProcessBusBuffers::default(),
            processing_start_refusals: 0,
            refused_start_request: 0,
            process_refused: false,
            processing_start_refused: false,
            start_refusal_signalled: false,
            process_refusal_reported: false,
            dropped_edits_reported: false,
            dropped_reports_reported: false,
            reported_restart_flags: 0,
            layout_refusal: None,
            layout_refusal_reported: false,
            published_out_of_service: None,
        };
        wrapper.read_controller_caches();
        wrapper.activate()?;
        // A plugin may ask for a re-read while activating, before the wake
        // that would carry it is installed.
        wrapper.re_read_controller();
        Ok(wrapper)
    }

    /// Read what the wrapper keeps from the controller: the read-only
    /// parameters and the MIDI controller assignments. **Control path, on the
    /// UI thread**, which VST3 binds the controller to.
    pub(in crate::vst3_wrapper) fn read_controller_caches(&mut self) {
        self.read_only_parameters = self
            .instance
            .controller()
            .map(read_only_parameter_ids)
            .unwrap_or_default();
        self.midi_controller_assignments = self.instance.controller().map_or_else(
            MidiControllerAssignments::none,
            MidiControllerAssignments::read,
        );
    }

    /// Find the component's audio processor and bring the component up on it.
    /// Entering the processing state is left to the processing thread — the
    /// audio thread, or an offline instance's render thread — which is the only
    /// thread that enters it once blocks flow.
    pub(in crate::vst3_wrapper) fn activate(&mut self) -> Result<(), Vst3Error> {
        let Some(processor) = self.instance.component().cast::<IAudioProcessor>() else {
            return Err(Vst3Error::NoAudioProcessor {
                name: self.instance.name().to_string(),
            });
        };
        // SAFETY: `activate` runs once, from `activated`, on an instance that
        // `Vst3Instance::create` initialised and never activated; `processor` is
        // that component's own audio processor.
        unsafe { self.configure_and_activate(&processor) }?;
        self.processor = Some(processor);
        Ok(())
    }

    /// Negotiate buses, activate them, declare the processing setup, and make
    /// the component active — the whole of what an inactive component needs
    /// before blocks, and the order VST3 defines it in.
    ///
    /// # Safety
    /// The component must be initialised and inactive, `processor` must be its
    /// own audio processor, and the caller must hold exclusive access, so no
    /// `process` runs concurrently.
    pub(in crate::vst3_wrapper) unsafe fn configure_and_activate(
        &mut self,
        processor: &ComPtr<IAudioProcessor>,
    ) -> Result<(), Vst3Error> {
        let component = self.instance.component();

        // Before activation, because `setBusArrangements` is only defined
        // while the component is inactive — and after it, every block's
        // shape is fixed by what the plugin agreed to here.
        // SAFETY: this fn's contract makes the component initialised and
        // inactive and `processor` its own audio processor.
        let negotiated = unsafe {
            negotiate_bus_layout(
                component,
                processor,
                &mut self.active_input_buses,
                &mut self.active_output_buses,
                self.instance.name(),
            )
        }?;
        let bus_layout = negotiated.geometry;

        // SAFETY: the component is initialised and still inactive, the only
        // state in which bus activation is defined, and `bus_layout` was just
        // negotiated from this component.
        unsafe {
            activate_audio_buses(
                component,
                BusDirection::Input,
                &bus_layout.inputs,
                negotiated.input_programme,
                &mut self.active_input_buses,
                self.instance.name(),
            )
        }?;
        // SAFETY: as above; the component is initialised and inactive.
        unsafe {
            activate_audio_buses(
                component,
                BusDirection::Output,
                &bus_layout.outputs,
                negotiated.output_programme,
                &mut self.active_output_buses,
                self.instance.name(),
            )
        }?;
        validate_process_bus_widths(&bus_layout, self.instance.name())?;
        if self.accepts_midi {
            // SAFETY: as above; the component is initialised and inactive.
            unsafe { activate_first_event_bus(component) };
        }

        let mut setup = self.process_setup();
        // SAFETY: the component is initialised and inactive, the state
        // `setupProcessing` requires; `setup` is a live local read during the call.
        if unsafe { processor.setupProcessing(&mut setup) } != kResultOk {
            return Err(Vst3Error::ProcessingSetupRefused {
                name: self.instance.name().to_string(),
            });
        }

        // SAFETY: the component is initialised, set up and inactive; the caller's
        // exclusive access keeps any `process` from running concurrently.
        if unsafe { component.setActive(1) } != kResultOk {
            return Err(Vst3Error::ActivateRefused {
                name: self.instance.name().to_string(),
            });
        }

        // Every geometry-dependent allocation happens here, on the control
        // path: a block reads the bus count out of these arrays rather than out
        // of the plugin, and growing them would be an allocation on the audio
        // thread.
        self.input_bus_buffers = ProcessBusBuffers::new(&bus_layout.inputs);
        self.output_bus_buffers = ProcessBusBuffers::new(&bus_layout.outputs);
        self.bus_layout = bus_layout;
        self.detector = None;
        self.input_programme = negotiated.input_programme;
        self.output_programme = negotiated.output_programme;
        self.audio_ports = negotiated.ports;
        self.activated = true;
        self.processing_start_refusals = 0;
        // The first audio block enters the processing state, on the thread VST3
        // requires for it.
        self.processing.request_start();
        Ok(())
    }

    pub(in crate::vst3_wrapper) fn process_setup(&self) -> ProcessSetup {
        ProcessSetup {
            processMode: self.process_mode,
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
            maxSamplesPerBlock: MAX_BUFFER as int32,
            sampleRate: self.sample_rate,
        }
    }

    /// Whether the plugin has flagged a latency change not yet polled. Reads
    /// the host's flag only; the plugin is not called.
    pub fn has_pending_latency_change(&self) -> bool {
        self.instance.host.state.is_latency_dirty()
    }

    /// The per-instance host state the plugin's callbacks write into.
    pub fn host_state(&self) -> Arc<Vst3HostState> {
        Arc::clone(&self.instance.host.state)
    }

    /// The queue this plugin's own editor edits land in. Clone it to drain
    /// without holding the wrapper.
    pub fn parameter_event_queue(&self) -> Arc<PluginParameterEventQueue> {
        self.instance.host.state.parameter_event_queue()
    }

    /// Install the wake fired when this plugin flags a latency change. First
    /// install wins, so the wake cannot be hijacked mid-life.
    pub fn set_latency_change_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        self.instance.host.state.set_latency_notifier(notifier)
    }

    /// Install the wake fired for every plugin-initiated ask this host answers
    /// off the calling thread — today, the `IComponentHandler2::setDirty`
    /// report that an edit the plugin made itself is unsaved. First install
    /// wins; a second call reports `false`.
    pub fn set_plugin_host_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        self.instance.host.state.set_request_notifier(notifier)
    }
    /// The class CID this instance was created from, as the scanner spells it.
    pub fn descriptor_id(&self) -> &str {
        &self.descriptor_id
    }

    /// The rate this instance was activated at.
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }
    /// Leave the processing state from a thread that is not the audio thread.
    ///
    /// Only correct when no further block will arrive: VST3 requires
    /// `setProcessing(false)` before `setActive(false)`, and a slot already out
    /// of the graph has no audio thread left to do it. Counted so the deviation
    /// stays visible.
    pub fn force_stop_processing_off_audio_thread(&mut self) {
        self.processing.request_stop();
        if !self.processing.is_processing() {
            return;
        }
        if let Some(processor) = &self.processor {
            // SAFETY: the processor is live and active.
            unsafe {
                processor.setProcessing(0);
            }
        }
        self.processing.mark_stopped();
        self.processing.count_off_audio_thread_stop();
    }
    /// The notes this instance's plugin produced, for the control path to
    /// drain. Routing them is not this backend's concern; each keeps the frame
    /// offset the plugin gave it inside its block.
    pub fn output_note_queue(&self) -> Arc<OutputNoteQueue> {
        Arc::clone(&self.output_notes)
    }
}

impl Drop for Vst3Wrapper {
    /// Leave the processing and active states here, before `instance` drops and
    /// terminates the plugin. VST3 requires that order, and a component
    /// terminated while still active is a plugin asked to tear down state it
    /// believes is in use.
    fn drop(&mut self) {
        // Before anything else: the editor is detached and released while the
        // plugin that created its view is still initialised.
        self.close_editor();
        self.force_stop_processing_off_audio_thread();
        // An offline print has no block after its last one, and an inactive or
        // layout-refused instance has no block left to take a value, so what
        // still waits is lost.
        if self.process_mode == ProcessModes_::kOffline as int32
            || !self.activated
            || self.layout_refusal.is_some()
        {
            let state = &self.instance.host.state;
            let counted_before = state.dropped_parameter_edits();
            // An edit waiting beside a failed write of its parameter is one
            // loss, not two.
            let edits = state.peek_parameter_edits(self.gesture_scratch.as_mut_slice());
            for update in &self.gesture_scratch[..edits] {
                self.failed_writes.discard(update.param_id);
            }
            let failed = u32::try_from(self.failed_writes.len()).unwrap_or(u32::MAX);
            state.add_dropped_parameter_edits(failed);
            state.drop_waiting_parameter_edits();
            // An earlier loss line does not include these, so the total is
            // said again.
            if state.dropped_parameter_edits() != counted_before {
                self.dropped_edits_reported = false;
            }
        }
        self.report_dropped_values();

        if !self.activated {
            return;
        }
        // SAFETY: the component is live and active until this call.
        unsafe {
            self.instance.component().setActive(0);
        }
        self.activated = false;
    }
}
