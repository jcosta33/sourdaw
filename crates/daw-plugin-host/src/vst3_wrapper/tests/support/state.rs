//! Observable state recorded by the fake VST3 plugin.

use super::super::*;

/// Everything a test can observe about what the host did to the plugin.
#[derive(Default)]
pub(in crate::vst3_wrapper::tests) struct FakeState {
    pub(in crate::vst3_wrapper::tests) initialize_calls: AtomicI32,
    pub(in crate::vst3_wrapper::tests) terminate_calls: AtomicI32,
    pub(in crate::vst3_wrapper::tests) setup_calls: AtomicI32,
    pub(in crate::vst3_wrapper::tests) set_active_calls: AtomicI32,
    pub(in crate::vst3_wrapper::tests) set_processing_calls: AtomicI32,
    pub(in crate::vst3_wrapper::tests) process_calls: AtomicI32,
    /// Parameter queues the last block carried, so a test can prove it measured
    /// a busy block rather than an empty one.
    pub(in crate::vst3_wrapper::tests) parameter_queues_seen: AtomicI32,
    pub(in crate::vst3_wrapper::tests) active: AtomicBool,
    pub(in crate::vst3_wrapper::tests) processing: AtomicBool,
    pub(in crate::vst3_wrapper::tests) component_connects: AtomicI32,
    pub(in crate::vst3_wrapper::tests) controller_connects: AtomicI32,

    /// Normalised gain, as the *processor* believes it. Only a parameter change
    /// arriving inside `ProcessData` moves this, which is what makes it evidence
    /// that the host mediated the write.
    pub(in crate::vst3_wrapper::tests) processor_gain: AtomicU64,
    /// Normalised gain, as the *controller* believes it.
    pub(in crate::vst3_wrapper::tests) controller_gain: AtomicU64,

    pub(in crate::vst3_wrapper::tests) latency: AtomicU32,
    /// The processing tail the plugin declares, in frames.
    pub(in crate::vst3_wrapper::tests) tail: AtomicU32,
    pub(in crate::vst3_wrapper::tests) event_input_buses: AtomicI32,
    pub(in crate::vst3_wrapper::tests) max_block: AtomicI32,
    pub(in crate::vst3_wrapper::tests) sample_rate: AtomicU64,
    /// The `processMode` of the last `setupProcessing` and of the last
    /// `ProcessData`. Start at [`MODE_NEVER_STATED`], because `kRealtime` is
    /// zero and a default-initialised field would read as a realtime host.
    pub(in crate::vst3_wrapper::tests) setup_process_mode: AtomicI32,
    pub(in crate::vst3_wrapper::tests) block_process_mode: AtomicI32,
    pub(in crate::vst3_wrapper::tests) saw_process_context: AtomicBool,
    pub(in crate::vst3_wrapper::tests) saw_tempo: AtomicU64,

    pub(in crate::vst3_wrapper::tests) component_chunk: Mutex<Vec<u8>>,
    pub(in crate::vst3_wrapper::tests) controller_chunk: Mutex<Vec<u8>>,
    pub(in crate::vst3_wrapper::tests) controller_saw_component_chunk: Mutex<Vec<u8>>,
    /// Every note the plugin was handed, as `(channel, pitch, is_note_on,
    /// sample_offset)`. The offset is recorded because it is the one field a
    /// host can get wrong without the note going missing.
    pub(in crate::vst3_wrapper::tests) notes: Mutex<Vec<(i16, i16, bool, int32)>>,
    /// Every point of every parameter queue the plugin was handed, as
    /// `(parameter, sample_offset, value)`, across blocks.
    pub(in crate::vst3_wrapper::tests) parameter_points: Mutex<Vec<(ParamID, int32, f64)>>,
    /// The controller assignments this plugin's `IMidiMapping` answers, as
    /// `(channel, controller number, parameter)`.
    pub(in crate::vst3_wrapper::tests) midi_assignments: Mutex<Vec<(i16, i16, ParamID)>>,
    pub(in crate::vst3_wrapper::tests) handler: Mutex<Option<ComPtr<IComponentHandler>>>,
    /// Whether the controller has stopped declaring the meter read-only.
    pub(in crate::vst3_wrapper::tests) meter_writable: AtomicBool,
    #[cfg(any(test, feature = "engine-owned-command-fixture"))]
    pub(in crate::vst3_wrapper::tests) accept_meter_setter: AtomicBool,
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) reenter_editor_on_setter: AtomicBool,
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) retitle_on_setter: AtomicBool,
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) refuse_meter_info: AtomicBool,
    /// During the next activation, make the meter writable and raise
    /// `kParamTitlesChanged`.
    pub(in crate::vst3_wrapper::tests) retitle_during_activation: AtomicBool,
    /// How many further reads of the parameter list end by making the meter
    /// writable and raising `kParamTitlesChanged`.
    pub(in crate::vst3_wrapper::tests) retitles_during_read: AtomicI32,
    /// Reads of the parameter list that reached its last entry.
    pub(in crate::vst3_wrapper::tests) controller_reads: AtomicI32,
    /// What the processor reports in every block's `outputParameterChanges`.
    pub(in crate::vst3_wrapper::tests) output_reports: Mutex<Vec<(ParamID, f64)>>,

    /// The audio buses the plugin declares, and the arrangement it currently
    /// runs each of them at.
    pub(in crate::vst3_wrapper::tests) buses: Mutex<FakeBuses>,
    /// Optional replacement bus list installed inside `setBusArrangements` to
    /// simulate a stateful plugin mutating `getBusCount` / `getBusInfo` after
    /// negotiation (TOCTOU).
    pub(in crate::vst3_wrapper::tests) buses_after_arrangements: Mutex<Option<FakeBuses>>,
    /// During the next component activation, silently widen an activated detector.
    pub(in crate::vst3_wrapper::tests) widen_detector_during_activation: AtomicBool,
    /// Every `activateBus(kAudio, dir, index, state)` call received from the host.
    pub(in crate::vst3_wrapper::tests) audio_bus_activations: Mutex<Vec<(int32, int32, bool)>>,
    /// Return code from `activateBus(kAudio, ...)` (`kResultOk` by default).
    /// Non-`kResultOk` leaves `FakeBus::active` unchanged to simulate a plugin
    /// refusing activation or deactivation.
    pub(in crate::vst3_wrapper::tests) activate_bus_result: AtomicI32,
    /// Set by `record_bus_shape` if any active audio bus with `numChannels > 0`
    /// is handed a null or partial `channelBuffers32` table, or a channel
    /// count that differs from its declared width.
    pub(in crate::vst3_wrapper::tests) active_null_buffer_violation: AtomicBool,
    /// A plugin that will not change a bus arrangement for anybody.
    pub(in crate::vst3_wrapper::tests) refuses_arrangements: AtomicBool,
    /// How many times the host stated an arrangement, so a test can prove it
    /// asked rather than assumed.
    pub(in crate::vst3_wrapper::tests) arrangement_requests: AtomicI32,
    /// How many times the host asked the controller for a parameter's text.
    pub(in crate::vst3_wrapper::tests) text_requests: AtomicI32,
    /// The exact bus shape the last block was handed, per direction.
    pub(in crate::vst3_wrapper::tests) observed_inputs: Mutex<Vec<ObservedBus>>,
    pub(in crate::vst3_wrapper::tests) observed_outputs: Mutex<Vec<ObservedBus>>,

    /// A processor that refuses to enter the processing state.
    pub(in crate::vst3_wrapper::tests) refuses_processing_start: AtomicBool,
    /// A component that refuses to become active again.
    pub(in crate::vst3_wrapper::tests) refuses_activation: AtomicBool,
    /// A component that refuses to stop being active.
    pub(in crate::vst3_wrapper::tests) refuses_deactivation: AtomicBool,
    /// A processor that refuses to render the block it was handed, answering a
    /// failure tresult without writing an output buffer.
    pub(in crate::vst3_wrapper::tests) refuses_process: AtomicBool,
    /// A value the processor cannot render: a block carrying it is refused.
    pub(in crate::vst3_wrapper::tests) fails_on_value: Mutex<Option<f64>>,
    /// How many blocks carried [`Self::fails_on_value`].
    pub(in crate::vst3_wrapper::tests) poisoned_calls: AtomicI32,
    /// Edits the plugin's editor makes while a refused `process` call runs.
    pub(in crate::vst3_wrapper::tests) edits_during_refused_process: Mutex<Vec<(ParamID, f64)>>,
    /// Interpret fixture state bytes as a normalized gain on restore.
    pub(in crate::vst3_wrapper::tests) restore_normalized_gain: AtomicBool,
    /// A processor that refuses the state a project restores into it.
    pub(in crate::vst3_wrapper::tests) refuses_set_state: AtomicBool,
    #[cfg(feature = "engine-owned-command-fixture")]
    pub(in crate::vst3_wrapper::tests) refuses_controller_component_state: AtomicBool,
    #[cfg(feature = "engine-owned-command-fixture")]
    pub(in crate::vst3_wrapper::tests) normalized_getter_threads: Mutex<Vec<ThreadId>>,
    /// A processor that will not report its own state.
    pub(in crate::vst3_wrapper::tests) fails_get_state: AtomicBool,

    /// The connection point each half was given, which is the host's proxy.
    pub(in crate::vst3_wrapper::tests) component_peer: Mutex<Option<ComPtr<IConnectionPoint>>>,
    /// The host application a plugin allocates its messages from.
    pub(in crate::vst3_wrapper::tests) host_application: Mutex<Option<ComPtr<IHostApplication>>>,
    /// Message ids each half received, with the thread that delivered them.
    pub(in crate::vst3_wrapper::tests) component_notifications: Mutex<Vec<(String, ThreadId)>>,
    pub(in crate::vst3_wrapper::tests) controller_notifications: Mutex<Vec<(String, ThreadId)>>,

    /// The editor this plugin offers, or `None` for a plugin with no editor —
    /// which is what a null `createView` means and the only way VST3 says it.
    pub(in crate::vst3_wrapper::tests) editor: Mutex<Option<Arc<FakeEditor>>>,
}

impl FakeState {
    /// The shape most plugins ship: one stereo main bus in each direction.
    pub(in crate::vst3_wrapper::tests) fn new() -> Arc<Self> {
        Self::with_buses(
            vec![FakeBus::main(SpeakerArr::kStereo)],
            vec![FakeBus::main(SpeakerArr::kStereo)],
        )
    }

    pub(in crate::vst3_wrapper::tests) fn with_buses(
        inputs: Vec<FakeBus>,
        outputs: Vec<FakeBus>,
    ) -> Arc<Self> {
        let state = Arc::new(Self::default());
        state
            .setup_process_mode
            .store(MODE_NEVER_STATED, Ordering::Release);
        state
            .block_process_mode
            .store(MODE_NEVER_STATED, Ordering::Release);
        state
            .processor_gain
            .store(1.0f64.to_bits(), Ordering::Release);
        state
            .controller_gain
            .store(1.0f64.to_bits(), Ordering::Release);
        state
            .activate_bus_result
            .store(kResultOk, Ordering::Release);
        *state.buses.lock().expect("bus mutex") = FakeBuses { inputs, outputs };
        // Reserved up front so neither the note log nor the bus observation can
        // allocate inside `process`: the allocation test measures the whole
        // call, and a fake that grows a `Vec` there would be indistinguishable
        // from a host that allocates.
        state
            .notes
            .lock()
            .expect("notes mutex")
            .reserve(MAX_MIDI_EVENTS_PER_BLOCK * 4);
        state
            .parameter_points
            .lock()
            .expect("parameter point mutex")
            .reserve(MAX_MIDI_EVENTS_PER_BLOCK * 4);
        state
            .observed_inputs
            .lock()
            .expect("observation mutex")
            .reserve(OBSERVED_BUS_CAPACITY);
        state
            .observed_outputs
            .lock()
            .expect("observation mutex")
            .reserve(OBSERVED_BUS_CAPACITY);
        state
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn with_event_input() -> Arc<Self> {
        let state = Self::new();
        state.event_input_buses.store(1, Ordering::Release);
        state
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn observed_inputs(&self) -> Vec<ObservedBus> {
        self.observed_inputs
            .lock()
            .expect("observation mutex")
            .clone()
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn observed_outputs(&self) -> Vec<ObservedBus> {
        self.observed_outputs
            .lock()
            .expect("observation mutex")
            .clone()
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn audio_bus_activations(
        &self,
    ) -> Vec<(int32, int32, bool)> {
        self.audio_bus_activations
            .lock()
            .expect("bus activation mutex")
            .clone()
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn active_buses(&self, direction: int32) -> Vec<bool> {
        self.buses
            .lock()
            .expect("bus mutex")
            .of(direction)
            .iter()
            .map(|bus| bus.active)
            .collect()
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn controller_notifications(
        &self,
    ) -> Vec<(String, ThreadId)> {
        self.controller_notifications
            .lock()
            .expect("notification mutex")
            .clone()
    }

    /// Remember the host application VST3 hands a plugin in `initialize`, which
    /// is the only place a plugin can get one.
    ///
    /// # Safety
    /// `context` is the pointer the host passed to `initialize`.
    pub(in crate::vst3_wrapper::tests) unsafe fn remember_host(&self, context: *mut FUnknown) {
        // SAFETY: per this fn's contract `context` is null or the live host
        // object the host passed to `initialize`; `from_raw` maps null to `None`.
        let Some(context) = (unsafe { ComRef::from_raw(context) }) else {
            return;
        };
        let Some(application) = context.cast::<IHostApplication>() else {
            return;
        };
        *self.host_application.lock().expect("host mutex") = Some(application);
    }

    /// The component telling its controller something, exactly the way a real
    /// one does: a message allocated from the host, handed to the connection
    /// point the host connected it to.
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn send_from_component(&self, message_id: &str) -> tresult {
        let message = self
            .new_message(message_id)
            .expect("the host allocates a message for the plugin");
        let peer = self.component_peer.lock().expect("peer mutex");
        let peer = peer
            .as_ref()
            .expect("the host connected the component to something");
        // SAFETY: the peer is the host's own proxy, live for the instance's life.
        unsafe { peer.notify(message.as_ptr()) }
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn new_message(
        &self,
        message_id: &str,
    ) -> Option<ComPtr<IMessage>> {
        let application = self.host_application.lock().expect("host mutex");
        let application = application.as_ref()?;
        let mut class_id = tuid_from_guid(&IMessage::IID);
        let mut interface_id = tuid_from_guid(&IMessage::IID);
        let mut object: *mut std::ffi::c_void = ptr::null_mut();
        // SAFETY: the application is live, and both ids are valid out-parameters
        // of exactly the declared size.
        let created =
            unsafe { application.createInstance(&mut class_id, &mut interface_id, &mut object) };
        if created != kResultOk {
            return None;
        }
        // SAFETY: on `kResultOk` the host wrote an owned `IMessage` pointer (or
        // null, which `from_raw` maps to `None`) into `object`; ownership moves to the `ComPtr`.
        let message = unsafe { ComPtr::<IMessage>::from_raw(object as *mut IMessage) }?;
        let id = CString::new(message_id).expect("a test id has no null byte");
        // SAFETY: the message is live and the id outlives the call, which copies it.
        unsafe { message.setMessageID(id.as_ptr()) };
        Some(message)
    }

    pub(in crate::vst3_wrapper::tests) fn processor_gain(&self) -> f64 {
        f64::from_bits(self.processor_gain.load(Ordering::Acquire))
    }

    pub(in crate::vst3_wrapper::tests) fn controller_gain(&self) -> f64 {
        f64::from_bits(self.controller_gain.load(Ordering::Acquire))
    }

    /// The plugin's own editor moving a parameter, which is how a real plugin
    /// tells the host a value changed.
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn perform_edit_from_editor(&self, value: f64) {
        self.perform_edit_on(GAIN_PARAM, value);
    }

    pub(in crate::vst3_wrapper::tests) fn perform_edit_on(&self, param_id: ParamID, value: f64) {
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe { handler.beginEdit(param_id) };
        // SAFETY: as above; the handler is still held by the locked slot.
        unsafe { handler.performEdit(param_id, value) };
        // SAFETY: as above.
        unsafe { handler.endEdit(param_id) };
    }

    /// The plugin declaring a new latency, the way a real one does.
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn declare_latency(&self, samples: u32) {
        self.latency.store(samples, Ordering::Release);
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe {
            handler.restartComponent(RestartFlags_::kLatencyChanged as int32);
        }
    }

    /// The plugin announcing a bus layout change (`kIoChanged`).
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn request_io_changed(&self) {
        self.request_restart(RestartFlags_::kIoChanged);
    }

    pub(in crate::vst3_wrapper::tests) fn request_restart(&self, flags: int32) {
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe {
            handler.restartComponent(flags);
        }
    }

    /// The plugin's own editor reporting unsaved state, the way a real one
    /// does: `setDirty(true)` on the handler the host handed its controller,
    /// queried for `IComponentHandler2` — the only route VST3 gives it.
    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn mark_own_state_dirty(&self) {
        let handler = self.handler.lock().expect("handler mutex");
        let Some(handler) = handler.as_ref() else {
            panic!("the host never gave the plugin a component handler");
        };
        let Some(handler2) = handler.cast::<IComponentHandler2>() else {
            panic!("the host's handler answers queryInterface for IComponentHandler2");
        };
        // SAFETY: the handler is live for as long as the wrapper is.
        unsafe { handler2.setDirty(1) };
    }
}
