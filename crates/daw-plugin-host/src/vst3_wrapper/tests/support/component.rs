//! Fake component classes and the shared component/process behavior.

use super::super::*;

// ── The fake plugin ─────────────────────────────────────────────────────

/// A processor with no controller at all.
pub(in crate::vst3_wrapper::tests) struct FakeProcessorOnly {
    pub(in crate::vst3_wrapper::tests) state: Arc<FakeState>,
}

impl Class for FakeProcessorOnly {
    type Interfaces = (IComponent, IAudioProcessor);
}

/// A plugin whose component and controller are one object — the shape most
/// modern VST3 plugins ship.
pub(in crate::vst3_wrapper::tests) struct FakeCombined {
    pub(in crate::vst3_wrapper::tests) state: Arc<FakeState>,
}

impl Class for FakeCombined {
    type Interfaces = (IComponent, IAudioProcessor, IEditController, IMidiMapping);
}

/// The processor half of a plugin that ships its controller as a separate class.
pub(in crate::vst3_wrapper::tests) struct FakeSplitComponent {
    pub(in crate::vst3_wrapper::tests) state: Arc<FakeState>,
}

impl Class for FakeSplitComponent {
    type Interfaces = (IComponent, IAudioProcessor, IConnectionPoint);
}

// ── Component behaviour, shared by both shapes ──────────────────────────

pub(in crate::vst3_wrapper::tests) fn component_bus_count(
    state: &FakeState,
    media: int32,
    direction: int32,
) -> int32 {
    if media == MediaTypes_::kAudio as int32 {
        return state.buses.lock().expect("bus mutex").of(direction).len() as int32;
    }
    if media == MediaTypes_::kEvent as int32 && direction == BusDirections_::kInput as int32 {
        return state.event_input_buses.load(Ordering::Acquire);
    }
    0
}

pub(in crate::vst3_wrapper::tests) fn audio_bus_at(
    state: &FakeState,
    direction: int32,
    index: int32,
) -> Option<FakeBus> {
    let index = usize::try_from(index).ok()?;
    state
        .buses
        .lock()
        .expect("bus mutex")
        .of(direction)
        .get(index)
        .copied()
}

/// # Safety
/// `bus` is null or points to a `BusInfo` the caller owns and nothing else
/// accesses for the duration of the call (the host's `getBusInfo` out-parameter).
pub(in crate::vst3_wrapper::tests) unsafe fn component_bus_info(
    state: &FakeState,
    media: int32,
    direction: int32,
    index: int32,
    bus: *mut BusInfo,
) -> tresult {
    if media == MediaTypes_::kAudio as int32 {
        let Some(declared) = audio_bus_at(state, direction, index) else {
            return kInvalidArgument;
        };
        if declared.describe_result != kResultOk {
            return declared.describe_result;
        }
        // SAFETY: `bus` meets this fn's contract, which `write_bus_info` shares.
        unsafe {
            write_bus_info(
                bus,
                media,
                direction,
                declared
                    .reported_channels
                    .unwrap_or_else(|| declared.channels()),
                declared.bus_type,
                declared.flags,
            )
        };
        if !bus.is_null() {
            let custom_name = if direction == BusDirections_::kInput as int32 {
                state
                    .custom_input_names
                    .lock()
                    .expect("custom input names mutex")
                    .get(index as usize)
                    .copied()
                    .flatten()
            } else {
                state
                    .custom_output_names
                    .lock()
                    .expect("custom output names mutex")
                    .get(index as usize)
                    .copied()
                    .flatten()
            };
            let name = custom_name.unwrap_or(match declared.bus_type {
                kind if kind == BusTypes_::kMain as int32 => "Main",
                kind if kind == BusTypes_::kAux as int32 => "Detector",
                _ => "Unknown",
            });
            // SAFETY: the non-null out-parameter is writable per this fn's contract.
            let name_out = unsafe { &mut (*bus).name };
            for (slot, code_unit) in name_out.iter_mut().zip(name.encode_utf16()) {
                *slot = code_unit;
            }
        }
        return kResultOk;
    }
    if index != 0 || component_bus_count(state, media, direction) == 0 {
        return kInvalidArgument;
    }
    // SAFETY: `bus` meets this fn's contract, which `write_bus_info` shares.
    unsafe { write_bus_info(bus, media, direction, 0, BusTypes_::kMain as int32, 0) };
    kResultOk
}

/// # Safety
/// `bus` is null or points to a writable `BusInfo` no one else accesses during the call.
pub(in crate::vst3_wrapper::tests) unsafe fn write_bus_info(
    bus: *mut BusInfo,
    media: int32,
    direction: int32,
    channels: int32,
    bus_type: int32,
    flags: uint32,
) {
    if bus.is_null() {
        return;
    }
    // SAFETY: `bus` is non-null (checked above) and writable per this fn's contract.
    unsafe { (*bus).mediaType = media };
    // SAFETY: as above.
    unsafe { (*bus).direction = direction };
    // SAFETY: as above.
    unsafe { (*bus).channelCount = channels };
    // SAFETY: as above.
    unsafe { (*bus).busType = bus_type };
    // SAFETY: as above.
    unsafe { (*bus).flags = flags };
}

/// The plugin's answer to the arrangement the host states.
///
/// A real plugin either takes the host's width or keeps its own, and
/// `getBusArrangement` afterwards is the only thing that says which happened —
/// so the fake stores what it accepted and reports it back.
///
/// # Safety
/// `inputs` and `outputs` are each null or address at least `num_ins` / `num_outs`
/// readable arrangements, as VST3's `setBusArrangements` requires of the host.
pub(in crate::vst3_wrapper::tests) unsafe fn fake_set_bus_arrangements(
    state: &FakeState,
    inputs: *mut SpeakerArrangement,
    num_ins: int32,
    outputs: *mut SpeakerArrangement,
    num_outs: int32,
) -> tresult {
    state.arrangement_requests.fetch_add(1, Ordering::AcqRel);
    let mut buses = state.buses.lock().expect("bus mutex");
    if usize::try_from(num_ins) != Ok(buses.inputs.len())
        || usize::try_from(num_outs) != Ok(buses.outputs.len())
    {
        return kResultFalse;
    }
    let refuses = state.refuses_arrangements.load(Ordering::Acquire);
    if !refuses {
        // SAFETY: the checked input count equals the length of the live array.
        unsafe { accept_arrangements(&mut buses.inputs, inputs) };
        // SAFETY: the checked output count equals the length of the live array.
        unsafe { accept_arrangements(&mut buses.outputs, outputs) };
    }
    if let Some(mutated) = state
        .buses_after_arrangements
        .lock()
        .expect("bus mutation mutex")
        .take()
    {
        *buses = mutated;
    }
    if refuses {
        return kResultFalse;
    }
    kResultOk
}

pub(in crate::vst3_wrapper::tests) fn component_activate_bus(
    state: &FakeState,
    media: int32,
    direction: int32,
    index: int32,
    active: u8,
) -> tresult {
    if media != MediaTypes_::kAudio as int32 {
        return kResultOk;
    }
    let active = active != 0;
    state
        .audio_bus_activations
        .lock()
        .expect("bus activation mutex")
        .push((direction, index, active));
    let mut buses = state.buses.lock().expect("bus mutex");
    let Ok(slot) = usize::try_from(index) else {
        return kInvalidArgument;
    };
    let Some(bus) = buses.of_mut(direction).get_mut(slot) else {
        return kInvalidArgument;
    };
    let result = state.activate_bus_result.load(Ordering::Acquire);
    if result != kResultOk {
        return result;
    }
    bus.active = active;
    kResultOk
}

/// # Safety
/// `requested` is null or addresses at least `buses.len()` readable arrangements.
pub(in crate::vst3_wrapper::tests) unsafe fn accept_arrangements(
    buses: &mut [FakeBus],
    requested: *mut SpeakerArrangement,
) {
    if requested.is_null() {
        return;
    }
    for (index, bus) in buses.iter_mut().enumerate() {
        // SAFETY: `requested` is non-null and `index < buses.len()`, within the
        // readable range this fn's contract gives it.
        let slot = unsafe { requested.add(index) };
        // SAFETY: `slot` is that in-range, readable element.
        bus.arrangement = unsafe { *slot };
    }
}

/// # Safety
/// `arrangement` is null or points to a writable `SpeakerArrangement`.
pub(in crate::vst3_wrapper::tests) unsafe fn fake_get_bus_arrangement(
    state: &FakeState,
    direction: int32,
    index: int32,
    arrangement: *mut SpeakerArrangement,
) -> tresult {
    if arrangement.is_null() {
        return kInvalidArgument;
    }
    let Some(bus) = audio_bus_at(state, direction, index) else {
        return kInvalidArgument;
    };
    if bus.arrangement_result != kResultOk {
        return bus.arrangement_result;
    }
    // SAFETY: `arrangement` is non-null (checked above) and writable per this fn's contract.
    unsafe { *arrangement = bus.arrangement };
    kResultOk
}

/// # Safety
/// `stream` is null or a live `IBStream` the host keeps alive for the call.
pub(in crate::vst3_wrapper::tests) unsafe fn component_set_state(
    state: &FakeState,
    stream: *mut IBStream,
) -> tresult {
    state
        .state_calls
        .lock()
        .expect("state calls")
        .push(StateCall::Component);
    if state.refuses_set_state.load(Ordering::Acquire) {
        return kResultFalse;
    }
    // SAFETY: `stream` is null or live per this fn's contract; `from_raw` maps null to `None`.
    let Some(stream) = (unsafe { ComRef::from_raw(stream) }) else {
        return kInvalidArgument;
    };
    // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
    let bytes = unsafe { read_all(stream) };
    *state.component_chunk.lock().expect("chunk mutex") = bytes;
    kResultOk
}

/// # Safety
/// `stream` is null or a live `IBStream` the host keeps alive for the call.
pub(in crate::vst3_wrapper::tests) unsafe fn component_get_state(
    state: &FakeState,
    stream: *mut IBStream,
) -> tresult {
    if state.fails_get_state.load(Ordering::Acquire) {
        return kResultFalse;
    }
    // SAFETY: `stream` is null or live per this fn's contract; `from_raw` maps null to `None`.
    let Some(stream) = (unsafe { ComRef::from_raw(stream) }) else {
        return kInvalidArgument;
    };
    // SAFETY: `stream` is the live stream just wrapped, valid for the whole call.
    unsafe { write_all(stream, &state.component_chunk.lock().expect("chunk mutex")) }
}

/// What a half was told, and on which thread — the whole reason a message is
/// routed through the host instead of straight to the peer.
///
/// # Safety
/// `message` is null or a live `IMessage` the host keeps alive for the call.
pub(in crate::vst3_wrapper::tests) unsafe fn record_notification(
    log: &Mutex<Vec<(String, ThreadId)>>,
    message: *mut IMessage,
) -> tresult {
    // SAFETY: `message` is null or live per this fn's contract; `from_raw` maps null to `None`.
    let Some(message) = (unsafe { ComRef::from_raw(message) }) else {
        return kInvalidArgument;
    };
    // SAFETY: `message` is live for the call.
    let id = unsafe { message.getMessageID() };
    if id.is_null() {
        return kInvalidArgument;
    }
    // SAFETY: `id` is non-null and, per `IMessage::getMessageID`, a NUL-terminated
    // string owned by the live message, which outlives this call.
    let id = unsafe { CStr::from_ptr(id) };
    log.lock().expect("notification mutex").push((
        id.to_string_lossy().into_owned(),
        std::thread::current().id(),
    ));
    kResultOk
}

/// # Safety
/// `stream` is a live `IBStream` whose `read` is callable on this thread.
pub(in crate::vst3_wrapper::tests) unsafe fn read_all(stream: ComRef<'_, IBStream>) -> Vec<u8> {
    let mut collected = Vec::new();
    let mut buffer = [0u8; 64];
    loop {
        let mut read = 0;
        // SAFETY: `stream` is live per this fn's contract; `buffer` is a local array
        // of `buffer.len()` writable bytes and `read` a local out-parameter.
        if unsafe {
            stream.read(
                buffer.as_mut_ptr() as *mut std::ffi::c_void,
                buffer.len() as int32,
                &mut read,
            )
        } != kResultOk
            || read == 0
        {
            return collected;
        }
        collected.extend_from_slice(&buffer[..read as usize]);
    }
}

/// # Safety
/// `stream` is a live `IBStream` whose `write` is callable on this thread.
pub(in crate::vst3_wrapper::tests) unsafe fn write_all(
    stream: ComRef<'_, IBStream>,
    bytes: &[u8],
) -> tresult {
    let mut written = 0;
    // SAFETY: `stream` is live per this fn's contract; `bytes` is a readable
    // slice of `bytes.len()` bytes (the cast to `*mut` is never written through
    // by a stream's `write`) and `written` a local out-parameter.
    unsafe {
        stream.write(
            bytes.as_ptr() as *mut std::ffi::c_void,
            bytes.len() as int32,
            &mut written,
        )
    }
}

/// Whether any point of the input parameter list is `wanted`.
///
/// # Safety
/// `parameters` is null or a list live for the call.
pub(in crate::vst3_wrapper::tests) unsafe fn carries_value(
    parameters: *mut IParameterChanges,
    wanted: f64,
) -> bool {
    // SAFETY: null or live, by this function's contract.
    let Some(changes) = (unsafe { ComRef::from_raw(parameters) }) else {
        return false;
    };
    // SAFETY: `changes` is live.
    (0..unsafe { changes.getParameterCount() }).any(|index| {
        // SAFETY: `changes` is live and `index` is below its count.
        let queue = unsafe { changes.getParameterData(index) };
        // SAFETY: null or a queue owned by `changes`.
        let Some(queue) = (unsafe { ComRef::from_raw(queue) }) else {
            return false;
        };
        // SAFETY: `queue` is live.
        (0..unsafe { queue.getPointCount() }).any(|point| {
            let (mut offset, mut value) = (0, 0.0);
            // SAFETY: `queue` is live; both out-parameters are locals.
            let read = unsafe { queue.getPoint(point, &mut offset, &mut value) };
            read == kResultOk && value == wanted
        })
    })
}

/// Apply whatever the host put in `inputParameterChanges`, then scale the block.
///
/// Reading the queue is the point: a host that never fills it leaves the gain at
/// its previous value and every gain assertion in this file fails.
///
/// # Safety
/// `data` is null or points to a `ProcessData` valid for the call, as VST3's
/// `process` requires of the host: nothing else accesses it during the call;
/// its `inputs`/`outputs` hold `numInputs`/`numOutputs` buses, each with
/// `numChannels` channel pointers of `numSamples` floats; `processContext`,
/// `inputParameterChanges`, `inputEvents` and `outputEvents` are null or live.
pub(in crate::vst3_wrapper::tests) unsafe fn fake_process(
    state: &FakeState,
    data: *mut ProcessData,
) -> tresult {
    if data.is_null() {
        return kInvalidArgument;
    }
    state.process_calls.fetch_add(1, Ordering::AcqRel);
    // SAFETY: `data` is non-null (checked above) and, by this fn's contract, the
    // host's live `ProcessData` for this call.
    let process_mode = unsafe { (*data).processMode };
    state
        .block_process_mode
        .store(process_mode, Ordering::Release);
    let notes = state.output_notes.lock().expect("output notes mutex");
    if !notes.is_empty() {
        let mut results = state.output_note_results.lock().expect("output results");
        results.clear();
        // SAFETY: `data` points to the host's live process data for this call.
        let output_events = unsafe { (*data).outputEvents };
        // SAFETY: the output list is null or live for this call.
        let events = unsafe { ComRef::from_raw(output_events) };
        for note in notes.iter() {
            // SAFETY: the ABI event is plain C data with valid zeroed fields.
            let mut event: Event = unsafe { std::mem::zeroed() };
            event.sampleOffset = note.frame_offset as int32;
            let velocity = f32::from(note.velocity) / 127.0;
            if note.is_note_on {
                event.r#type = EventTypes_::kNoteOnEvent as u16;
                event.__field0 = Event__type0 {
                    noteOn: NoteOnEvent {
                        channel: note.channel,
                        pitch: i16::from(note.note),
                        tuning: 0.0,
                        velocity,
                        length: 0,
                        noteId: -1,
                    },
                };
            } else {
                event.r#type = EventTypes_::kNoteOffEvent as u16;
                event.__field0 = Event__type0 {
                    noteOff: NoteOffEvent {
                        channel: note.channel,
                        pitch: i16::from(note.note),
                        velocity,
                        noteId: -1,
                        tuning: 0.0,
                    },
                };
            }
            let result = match events.as_ref() {
                // SAFETY: the list and the event are live for this call.
                Some(events) => unsafe { events.addEvent(&mut event) },
                None => kInvalidArgument,
            };
            results.push(result);
        }
    }
    drop(notes);

    let poison = *state.fails_on_value.lock().expect("poison");
    // SAFETY: `data` is non-null (checked above) and live for the call.
    let parameters = unsafe { (*data).inputParameterChanges };
    // SAFETY: `inputParameterChanges` is null or live for the call.
    let poisoned = poison.is_some_and(|poison| unsafe { carries_value(parameters, poison) });
    if poisoned {
        state.poisoned_calls.fetch_add(1, Ordering::AcqRel);
    }
    if poisoned || state.refuses_process.load(Ordering::Acquire) {
        // Before touching a buffer: a processor that answers a failure has told
        // the host its output means nothing, and one that wrote first would let
        // a host reading that output pass the test anyway. Parameter reports
        // and editor edits are not buffers, and may still happen.
        // SAFETY: `data` is non-null (checked above).
        let output_changes = unsafe { (*data).outputParameterChanges };
        // SAFETY: `outputParameterChanges` is null or live.
        if let Some(changes) = unsafe { ComRef::from_raw(output_changes) } {
            for &(id, value) in state.output_reports.lock().expect("report mutex").iter() {
                let mut index = 0;
                // SAFETY: `changes` is live; `id` and `index` are locals.
                let queue = unsafe { changes.addParameterData(&id, &mut index) };
                // SAFETY: `queue` is null or a queue owned by `changes`.
                if let Some(queue) = unsafe { ComRef::from_raw(queue) } {
                    // SAFETY: `queue` is live; `index` is a local.
                    unsafe { queue.addPoint(0, value, &mut index) };
                }
            }
        }
        let edits = std::mem::take(&mut *state.edits_during_refused_process.lock().expect("edits"));
        for (param_id, value) in edits {
            state.perform_edit_on(param_id, value);
        }
        return kResultFalse;
    }
    // SAFETY: `data` is non-null (checked above) and valid and unaliased per this fn's contract.
    let data = unsafe { &mut *data };

    // SAFETY: `data.inputs` and `data.numInputs` are the host's matching pair per the contract.
    unsafe {
        record_bus_shape(
            state,
            BusDirections_::kInput as int32,
            &state.observed_inputs,
            data.inputs,
            data.numInputs,
        )
    };
    // SAFETY: `data.outputs` and `data.numOutputs` are the host's matching pair per the contract.
    unsafe {
        record_bus_shape(
            state,
            BusDirections_::kOutput as int32,
            &state.observed_outputs,
            data.outputs,
            data.numOutputs,
        )
    };

    state
        .saw_process_context
        .store(!data.processContext.is_null(), Ordering::Release);
    if !data.processContext.is_null() {
        // SAFETY: `processContext` is non-null (checked above) and live for the call.
        state.saw_tempo.store(
            unsafe { (*data.processContext).tempo }.to_bits(),
            Ordering::Release,
        );
    }

    // SAFETY: `outputParameterChanges` is null or live for the call.
    if let Some(changes) = unsafe { ComRef::from_raw(data.outputParameterChanges) } {
        for &(id, value) in state.output_reports.lock().expect("report mutex").iter() {
            let mut index = 0;
            // SAFETY: `changes` is live; `id` and `index` are locals.
            let queue = unsafe { changes.addParameterData(&id, &mut index) };
            // SAFETY: `queue` is null or a queue owned by `changes`.
            if let Some(queue) = unsafe { ComRef::from_raw(queue) } {
                // SAFETY: `queue` is live; `index` is a local.
                unsafe { queue.addPoint(0, value, &mut index) };
            }
        }
    }

    state.parameter_queues_seen.store(0, Ordering::Release);
    // SAFETY: `inputParameterChanges` is null or live for the call; `from_raw` maps null to `None`.
    if let Some(changes) = unsafe { ComRef::from_raw(data.inputParameterChanges) } {
        // SAFETY: `changes` is live for the call.
        let queue_count = unsafe { changes.getParameterCount() };
        state
            .parameter_queues_seen
            .store(queue_count, Ordering::Release);
        // SAFETY: `changes` is live for the call.
        for index in 0..unsafe { changes.getParameterCount() } {
            // SAFETY: `changes` is live and `index` is below its parameter count.
            let queue_ptr = unsafe { changes.getParameterData(index) };
            // SAFETY: `queue_ptr` is null or a queue owned by `changes`, live for the call.
            let Some(queue) = (unsafe { ComRef::from_raw(queue_ptr) }) else {
                continue;
            };
            // SAFETY: `queue` is live for the call.
            unsafe { midi_controllers::record_parameter_points(state, queue) };
            // SAFETY: `queue` is live for the call.
            if unsafe { queue.getParameterId() } != GAIN_PARAM {
                continue;
            }
            // SAFETY: `queue` is live for the call.
            let points = unsafe { queue.getPointCount() };
            if points == 0 {
                continue;
            }
            let mut offset = 0;
            let mut value = 0.0;
            // SAFETY: `queue` is live, `points - 1` is its last point, and the
            // out-parameters are local.
            if unsafe { queue.getPoint(points - 1, &mut offset, &mut value) } == kResultOk {
                state
                    .processor_gain
                    .store(value.to_bits(), Ordering::Release);
            }
        }
    }

    // SAFETY: `inputEvents` is null or live for the call; `from_raw` maps null to `None`.
    if let Some(events) = unsafe { ComRef::from_raw(data.inputEvents) } {
        let mut notes = state.notes.lock().expect("notes mutex");
        // SAFETY: `events` is live for the call.
        for index in 0..unsafe { events.getEventCount() } {
            // SAFETY: `Event` is a plain-data bindgen struct and union of integers
            // and floats, for which all-zero bytes are a valid value.
            let mut event: Event = unsafe { std::mem::zeroed() };
            // SAFETY: `events` is live, `index` is below its count, and `event` is a local out-parameter.
            if unsafe { events.getEvent(index, &mut event) } != kResultOk {
                continue;
            }
            let is_on = event.r#type == EventTypes_::kNoteOnEvent as u16;
            let note = if is_on {
                // SAFETY: the union holds only plain integers and floats, all
                // initialised (zeroed, then filled by `getEvent`), and the type tag
                // says a note-on was written, so `noteOn` is the active variant.
                unsafe { event.__field0.noteOn }
            } else {
                NoteOnEvent {
                    // SAFETY: every union variant is plain initialised data, so
                    // reading `noteOff` yields a valid value whatever was written.
                    channel: unsafe { event.__field0.noteOff.channel },
                    // SAFETY: as for `channel`.
                    pitch: unsafe { event.__field0.noteOff.pitch },
                    tuning: 0.0,
                    velocity: 0.0,
                    length: 0,
                    noteId: -1,
                }
            };
            notes.push((note.channel, note.pitch, is_on, event.sampleOffset));
        }
    }

    {
        let aux_values = state
            .aux_output_values
            .lock()
            .expect("aux output values mutex");
        if !aux_values.is_empty() && data.numOutputs >= 1 && !data.outputs.is_null() {
            let fake_buses = state.buses.lock().expect("bus mutex");
            for (row, channel_values) in aux_values.iter().enumerate() {
                if row >= data.numOutputs as usize {
                    break;
                }
                if !fake_buses
                    .outputs
                    .get(row)
                    .is_some_and(|bus| bus.active)
                {
                    continue;
                }
                // SAFETY: `row < data.numOutputs` within the host's live array.
                let output_ptr = unsafe { data.outputs.add(row) };
                // SAFETY: `output_ptr` addresses a readable `AudioBusBuffers` entry.
                let output = unsafe { &*output_ptr };
                // SAFETY: 32-bit sample arm for an active bus.
                let out_buffers = unsafe { output.__field0.channelBuffers32 };
                if out_buffers.is_null() {
                    continue;
                }
                let channels = (output.numChannels.max(0) as usize).min(channel_values.len());
                for (channel, value) in channel_values.iter().copied().enumerate().take(channels) {
                    // SAFETY: `channel < output.numChannels`.
                    let slot = unsafe { out_buffers.add(channel) };
                    // SAFETY: `slot` addresses an initialized channel pointer entry.
                    let target = unsafe { *slot };
                    if target.is_null() {
                        continue;
                    }
                    for sample in 0..data.numSamples.max(0) as usize {
                        // SAFETY: `sample < data.numSamples` in host scratch.
                        let dst = unsafe { target.add(sample) };
                        // SAFETY: `dst` addresses a writable `f32` in the output buffer.
                        unsafe { *dst = value };
                    }
                }
            }
            return kResultOk;
        }
    }

    if data.numInputs < 1 || data.numOutputs < 1 || data.inputs.is_null() || data.outputs.is_null()
    {
        return kResultOk;
    }
    let gain = state.processor_gain() as f32;
    let (input_row, output_row) = {
        let declared = state.buses.lock().expect("bus mutex");
        let main_row = |buses: &[FakeBus]| {
            buses
                .iter()
                .position(|bus| bus.bus_type == BusTypes_::kMain as int32)
                .unwrap_or(0)
        };
        (main_row(&declared.inputs), main_row(&declared.outputs))
    };
    if input_row >= data.numInputs as usize || output_row >= data.numOutputs as usize {
        return kResultOk;
    }
    // SAFETY: the input table is non-null and the row is within its host-supplied count.
    let input_bus = unsafe { data.inputs.add(input_row) };
    // SAFETY: the selected row is readable for the duration of this call.
    let input = unsafe { &*input_bus };
    // SAFETY: the output table is non-null and the row is within its host-supplied count.
    let output_bus = unsafe { data.outputs.add(output_row) };
    // SAFETY: the selected row is readable for the duration of this call.
    let output = unsafe { &*output_bus };
    // SAFETY: this fake only accepts `kSample32` (`canProcessSampleSize`), so the
    // host fills the `channelBuffers32` variant; a pointer union read is always initialised.
    let in_buffers = unsafe { input.__field0.channelBuffers32 };
    // SAFETY: as above, for the output bus.
    let out_buffers = unsafe { output.__field0.channelBuffers32 };
    if in_buffers.is_null() || out_buffers.is_null() {
        return kResultOk;
    }
    let channels = input.numChannels.min(output.numChannels).max(0) as usize;
    for channel in 0..channels {
        // SAFETY: `in_buffers` is non-null and `channel < input.numChannels`
        // pointers, so the slot is in range.
        let source_slot = unsafe { in_buffers.add(channel) };
        // SAFETY: the slot is in range and holds an initialised channel pointer.
        let source = unsafe { *source_slot };
        // SAFETY: `out_buffers` is non-null and `channel < output.numChannels`.
        let target_slot = unsafe { out_buffers.add(channel) };
        // SAFETY: the slot is in range and holds an initialised channel pointer.
        let target = unsafe { *target_slot };
        if source.is_null() || target.is_null() {
            continue;
        }
        for sample in 0..data.numSamples as usize {
            // SAFETY: each channel buffer holds `numSamples` floats per the contract.
            let source_sample = unsafe { source.add(sample) };
            // SAFETY: as above, for the output channel.
            let target_sample = unsafe { target.add(sample) };
            // SAFETY: `source_sample` is in range and initialised.
            let scaled = unsafe { *source_sample } * gain;
            // SAFETY: `target_sample` is in range and writable; only raw pointers are
            // used, so an in-place buffer shared with the input creates no aliasing reference.
            unsafe { *target_sample = scaled };
        }
    }
    kResultOk
}

/// Record one direction's bus shape without allocating.
///
/// The vectors were reserved at construction because `process` is measured for
/// allocation, and a fake that grew one here would be indistinguishable from a
/// host that allocated on the audio thread.
///
/// # Safety
/// `buses` is null or addresses `count` readable `AudioBusBuffers`.
pub(in crate::vst3_wrapper::tests) unsafe fn record_bus_shape(
    state: &FakeState,
    direction: int32,
    into: &Mutex<Vec<ObservedBus>>,
    buses: *mut AudioBusBuffers,
    count: int32,
) {
    let mut observed = into.lock().expect("observation mutex");
    observed.clear();
    if buses.is_null() {
        return;
    }
    let fake_buses = state.buses.lock().expect("bus mutex");
    let declared = fake_buses.of(direction);
    for index in 0..count.max(0) as usize {
        // SAFETY: `buses` is non-null and `index < count`, in range per this fn's contract.
        let bus_ptr = unsafe { buses.add(index) };
        // SAFETY: that element is readable and not mutated during the call.
        let bus = unsafe { &*bus_ptr };
        // SAFETY: the fake accepts only 32-bit samples.
        let table = unsafe { bus.__field0.channelBuffers32 };
        let declared_bus = declared.get(index);
        let nonnull_slots = if !table.is_null()
            && bus.numChannels > 0
            && declared_bus.is_some_and(|declared_bus| declared_bus.channels() == bus.numChannels)
        {
            // SAFETY: the non-null table has the checked live arrangement width.
            let slots = unsafe { std::slice::from_raw_parts(table, bus.numChannels as usize) };
            Some(slots.iter().filter(|slot| !slot.is_null()).count())
        } else {
            None
        };
        if declared_bus.is_some_and(|declared_bus| declared_bus.active)
            && bus.numChannels > 0
            && nonnull_slots != Some(bus.numChannels as usize)
        {
            state
                .active_null_buffer_violation
                .store(true, Ordering::Release);
        }
        observed.push(ObservedBus {
            channels: bus.numChannels,
            silence_flags: bus.silenceFlags,
            nonnull_slots,
        });
    }
}

macro_rules! fake_component_impls {
    ($type:ty) => {
        impl IPluginBaseTrait for $type {
            unsafe fn initialize(&self, context: *mut FUnknown) -> tresult {
                self.state.initialize_calls.fetch_add(1, Ordering::AcqRel);
                // SAFETY: `context` is the pointer the host passed to `initialize`, as `remember_host` requires.
                unsafe { self.state.remember_host(context) };
                kResultOk
            }

            unsafe fn terminate(&self) -> tresult {
                self.state.terminate_calls.fetch_add(1, Ordering::AcqRel);
                kResultOk
            }
        }

        impl IComponentTrait for $type {
            unsafe fn getControllerClassId(&self, class_id: *mut TUID) -> tresult {
                // SAFETY: `class_id` is the host's out-parameter from `getControllerClassId`, as the callee requires.
                unsafe { Self::write_controller_class_id(class_id) }
            }

            unsafe fn setIoMode(&self, _mode: int32) -> tresult {
                kResultOk
            }

            unsafe fn getBusCount(&self, r#type: int32, dir: int32) -> int32 {
                component_bus_count(&self.state, r#type, dir)
            }

            unsafe fn getBusInfo(
                &self,
                r#type: int32,
                dir: int32,
                index: int32,
                bus: *mut BusInfo,
            ) -> tresult {
                // SAFETY: `bus` is the host's `getBusInfo` out-parameter: null or writable.
                unsafe { component_bus_info(&self.state, r#type, dir, index, bus) }
            }

            unsafe fn getRoutingInfo(
                &self,
                _in_info: *mut RoutingInfo,
                _out_info: *mut RoutingInfo,
            ) -> tresult {
                kNotImplemented
            }

            unsafe fn activateBus(
                &self,
                r#type: int32,
                dir: int32,
                index: int32,
                state: u8,
            ) -> tresult {
                component_activate_bus(&self.state, r#type, dir, index, state)
            }

            unsafe fn setActive(&self, state: u8) -> tresult {
                self.state.set_active_calls.fetch_add(1, Ordering::AcqRel);
                if state != 0 && self.state.refuses_activation.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                if state == 0 && self.state.refuses_deactivation.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                self.state.active.store(state != 0, Ordering::Release);
                if state != 0
                    && self
                        .state
                        .widen_detector_during_activation
                        .swap(false, Ordering::AcqRel)
                {
                    let mut buses = self.state.buses.lock().expect("bus mutex");
                    let detector = &mut buses.inputs[1];
                    assert!(detector.active);
                    detector.arrangement = SpeakerArr::kStereo;
                }
                if state != 0
                    && self
                        .state
                        .retitle_during_activation
                        .swap(false, Ordering::AcqRel)
                {
                    self.state.meter_writable.store(true, Ordering::Release);
                    self.state
                        .request_restart(RestartFlags_::kParamTitlesChanged);
                }
                kResultOk
            }

            unsafe fn setState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this `setState` call: null or live.
                unsafe { component_set_state(&self.state, state) }
            }

            unsafe fn getState(&self, state: *mut IBStream) -> tresult {
                // SAFETY: `state` is the host's stream for this `getState` call: null or live.
                unsafe { component_get_state(&self.state, state) }
            }
        }

        impl IAudioProcessorTrait for $type {
            unsafe fn setBusArrangements(
                &self,
                inputs: *mut u64,
                num_ins: int32,
                outputs: *mut u64,
                num_outs: int32,
            ) -> tresult {
                // SAFETY: VST3's `setBusArrangements` has the host pass arrays of
                // `num_ins` / `num_outs` arrangements, which is this callee's contract.
                unsafe {
                    fake_set_bus_arrangements(&self.state, inputs, num_ins, outputs, num_outs)
                }
            }

            unsafe fn getBusArrangement(&self, dir: int32, index: int32, arr: *mut u64) -> tresult {
                // SAFETY: `arr` is the host's out-parameter for `getBusArrangement`: null or writable.
                unsafe { fake_get_bus_arrangement(&self.state, dir, index, arr) }
            }

            unsafe fn canProcessSampleSize(&self, symbolic_sample_size: int32) -> tresult {
                if symbolic_sample_size == SymbolicSampleSizes_::kSample32 as int32 {
                    kResultOk
                } else {
                    kResultFalse
                }
            }

            unsafe fn getLatencySamples(&self) -> uint32 {
                self.state.latency.load(Ordering::Acquire)
            }

            unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
                if setup.is_null() {
                    return kInvalidArgument;
                }
                self.state.setup_calls.fetch_add(1, Ordering::AcqRel);
                // SAFETY: `setup` is non-null (checked above) and the host's live `ProcessSetup` for this call.
                let max_block = unsafe { (*setup).maxSamplesPerBlock };
                self.state.max_block.store(max_block, Ordering::Release);
                // SAFETY: as above.
                let sample_rate = unsafe { (*setup).sampleRate };
                self.state
                    .sample_rate
                    .store(sample_rate.to_bits(), Ordering::Release);
                // SAFETY: as above.
                let process_mode = unsafe { (*setup).processMode };
                self.state
                    .setup_process_mode
                    .store(process_mode, Ordering::Release);
                kResultOk
            }

            unsafe fn setProcessing(&self, state: u8) -> tresult {
                self.state
                    .set_processing_calls
                    .fetch_add(1, Ordering::AcqRel);
                if state != 0 && self.state.refuses_processing_start.load(Ordering::Acquire) {
                    return kResultFalse;
                }
                self.state.processing.store(state != 0, Ordering::Release);
                kResultOk
            }

            unsafe fn process(&self, data: *mut ProcessData) -> tresult {
                // SAFETY: `data` is the host's `ProcessData` for this `process` call, which is `fake_process`'s contract.
                unsafe { fake_process(&self.state, data) }
            }

            unsafe fn getTailSamples(&self) -> uint32 {
                self.state.tail.load(Ordering::Acquire)
            }
        }
    };
}

fake_component_impls!(FakeCombined);
fake_component_impls!(FakeSplitComponent);
fake_component_impls!(FakeProcessorOnly);

impl FakeProcessorOnly {
    /// # Safety
    /// `_class_id` is never dereferenced, so any value is sound.
    pub(in crate::vst3_wrapper::tests) unsafe fn write_controller_class_id(
        _class_id: *mut TUID,
    ) -> tresult {
        kNotImplemented
    }
}

impl FakeCombined {
    /// A combined class has no separate controller to name.
    ///
    /// # Safety
    /// `_class_id` is never dereferenced, so any value is sound.
    pub(in crate::vst3_wrapper::tests) unsafe fn write_controller_class_id(
        _class_id: *mut TUID,
    ) -> tresult {
        kNotImplemented
    }
}

impl FakeSplitComponent {
    /// # Safety
    /// `class_id` is null or points to a writable `TUID`.
    pub(in crate::vst3_wrapper::tests) unsafe fn write_controller_class_id(
        class_id: *mut TUID,
    ) -> tresult {
        if class_id.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `class_id` is non-null (checked above) and writable per this fn's contract.
        unsafe { *class_id = SPLIT_CONTROLLER_CID };
        kResultOk
    }
}

impl IConnectionPointTrait for FakeSplitComponent {
    unsafe fn connect(&self, other: *mut IConnectionPoint) -> tresult {
        // SAFETY: `other` is the host's connection point for this `connect` call: null or live;
        // `from_raw` maps null to `None`.
        let Some(peer) = (unsafe { ComRef::from_raw(other) }) else {
            return kInvalidArgument;
        };
        self.state.component_connects.fetch_add(1, Ordering::AcqRel);
        *self.state.component_peer.lock().expect("peer mutex") = Some(peer.to_com_ptr());
        kResultOk
    }

    unsafe fn disconnect(&self, _other: *mut IConnectionPoint) -> tresult {
        self.state.component_connects.fetch_sub(1, Ordering::AcqRel);
        *self.state.component_peer.lock().expect("peer mutex") = None;
        kResultOk
    }

    unsafe fn notify(&self, message: *mut IMessage) -> tresult {
        // SAFETY: `message` is the host's message for this `notify` call: null or live.
        unsafe { record_notification(&self.state.component_notifications, message) }
    }
}
