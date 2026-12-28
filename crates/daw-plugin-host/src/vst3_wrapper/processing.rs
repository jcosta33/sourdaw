//! Process-data setup, scratch buffers, and host process contexts.

use super::*;

/// Activate event bus zero, when the component has one. Bus zero is the main bus
/// by VST3 convention, and a component with no event input is not an error.
///
/// # Safety
/// `component` must be initialised and inactive.
pub(super) unsafe fn activate_first_event_bus(component: &ComPtr<IComponent>) {
    let media = MediaTypes_::kEvent as int32;
    let direction = BusDirections_::kInput as int32;
    // SAFETY: the `ComPtr` holds a reference on a live component, initialised
    // by this fn's contract.
    if unsafe { component.getBusCount(media, direction) } <= 0 {
        return;
    }
    // SAFETY: the component is initialised and inactive (this fn's contract), as
    // `activateBus` requires, and bus zero exists per the count just read.
    unsafe { component.activateBus(media, direction, 0, 1) };
}
/// Whether a `setProcessing(true)` answer means the plugin is processing.
///
/// `kNotImplemented` is the SDK's own default — `AudioEffect::setProcessing`
/// answers it — so a plugin that never overrode the call is telling the host it
/// has nothing to do on the transition, not refusing it. Reading it as a
/// refusal leaves every such plugin passing audio through unprocessed.
pub(super) fn entered_processing(result: tresult) -> bool {
    result == kResultOk || result == kNotImplemented
}
/// The `ProcessData` of a parameter flush: no audio buses and no input events,
/// the host's parameter list in and the output lists the processor answers on. VST3 defines a `process` call with `numInputs` and
/// `numOutputs` zeroed as the host's way to deliver parameter changes without
/// audio.
pub(super) fn flush_process_data(
    process_mode: int32,
    parameters: *mut IParameterChanges,
    output_parameters: *mut IParameterChanges,
    output_events: *mut IEventList,
) -> ProcessData {
    ProcessData {
        processMode: process_mode,
        symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
        numSamples: 0,
        numInputs: 0,
        numOutputs: 0,
        inputs: ptr::null_mut(),
        outputs: ptr::null_mut(),
        inputParameterChanges: parameters,
        outputParameterChanges: output_parameters,
        inputEvents: ptr::null_mut(),
        outputEvents: output_events,
        processContext: ptr::null_mut(),
    }
}
/// Copy the engine's channels into the main input bus's scratch for one block.
///
/// A main input narrower than the engine's pair hears the pair's average, which
/// is the stereo-to-mono downmix the Web Audio channel rules state for a mono
/// destination (`0.5 * (L + R)`) and what a mono-input plugin on a stereo
/// channel hears in an established DAW. Feeding it channel 0 alone would leave
/// anything panned right unheard. The average keeps a centred source at unity,
/// where an equal-power sum would raise it by 3 dB. The narrower output side
/// fans the other way (`process_block`), so a mono plugin on a stereo slot
/// takes the middle and returns to it.
///
/// RT-safe: plain loops over preallocated scratch.
pub(super) fn fill_input_scratch(
    scratch: &mut [[f32; MAX_BUFFER]; CHANNELS],
    inputs: &[&[f32]],
    fed_channels: usize,
    samples: usize,
) {
    if let ([left, right, ..], 1) = (inputs, fed_channels) {
        let len = left.len().min(right.len()).min(samples);
        let downmix = scratch[0][..len]
            .iter_mut()
            .zip(left[..len].iter().zip(&right[..len]));
        for (sample, (left, right)) in downmix {
            *sample = 0.5 * (left + right);
        }
        scratch[0][len..samples].fill(0.0);
        scratch[1][..samples].fill(0.0);
        return;
    }

    for (channel, destination) in scratch.iter_mut().enumerate() {
        let source = inputs.get(channel).filter(|_| channel < fed_channels);
        let len = source.map_or(0, |source| source.len().min(samples));
        if let Some(source) = source {
            destination[..len].copy_from_slice(&source[..len]);
        }
        destination[len..samples].fill(0.0);
    }
}
/// One ABI row and a disjoint channel table per bus, allocated from the agreed
/// geometry during activation. Active rows borrow their real scratch instead.
#[derive(Default)]
pub(super) struct ProcessBusBuffers {
    pub(super) descriptors: Vec<AudioBusBuffers>,
    pub(super) inactive_tables: Vec<Box<[*mut f32]>>,
}

impl ProcessBusBuffers {
    pub(super) fn new(geometry: &[BusGeometry]) -> Self {
        let (descriptors, inactive_tables) = geometry
            .iter()
            .map(|bus| {
                // SAFETY: AudioBusBuffers is plain C data whose union member is a
                // pointer; all-zero means no channels and no buffers.
                let descriptor = unsafe { std::mem::zeroed::<AudioBusBuffers>() };
                let table = vec![ptr::null_mut(); bus.channels].into_boxed_slice();
                (descriptor, table)
            })
            .unzip();
        Self {
            descriptors,
            inactive_tables,
        }
    }
}
/// Restore the descriptors in place. A declared
/// nonempty inactive bus has a table of null sample pointers, with every
/// channel flagged silent. The programme row receives its real scratch.
///
/// # Safety
/// `scratch` must address at least `HOST_CHANNELS` valid channel pointers that
/// outlive the process call. `programme`, when present, must be the active ABI
/// row for this geometry with a width at most `HOST_CHANNELS`.
pub(super) unsafe fn point_buses_at_scratch(
    buffers: &mut ProcessBusBuffers,
    programme: Option<ProgrammeBinding>,
    scratch: *mut *mut f32,
) {
    for (buffer, table) in buffers
        .descriptors
        .iter_mut()
        .zip(&mut buffers.inactive_tables)
    {
        buffer.numChannels = table.len() as int32;
        buffer.silenceFlags = silent_channel_flags(table.len());
        buffer.__field0.channelBuffers32 = if table.is_empty() {
            ptr::null_mut()
        } else {
            table.as_mut_ptr()
        };
    }
    if let Some(binding) = programme {
        let buffer = &mut buffers.descriptors[binding.row];
        buffer.numChannels = binding.channels as int32;
        buffer.silenceFlags = 0;
        buffer.__field0.channelBuffers32 = scratch;
    }
}
/// The pointer VST3 reads a bus array from: the first element, or null when the
/// plugin declared no bus in that direction. An empty `Vec`'s `as_mut_ptr` is a
/// dangling non-null address, and handing that to a plugin alongside a zero count
/// invites it to be dereferenced anyway.
pub(super) fn first_bus_pointer(buffers: &mut [AudioBusBuffers]) -> *mut AudioBusBuffers {
    if buffers.is_empty() {
        return ptr::null_mut();
    }
    buffers.as_mut_ptr()
}
pub(super) fn vst3_process_mode(mode: ProcessMode) -> int32 {
    match mode {
        ProcessMode::Realtime => ProcessModes_::kRealtime as int32,
        ProcessMode::Offline => ProcessModes_::kOffline as int32,
    }
}

pub(super) fn empty_process_context(sample_rate: f64) -> ProcessContext {
    // SAFETY: `ProcessContext` is plain `repr(C)` data; zero is a valid value
    // for every field, and `state` zero means "nothing below is valid".
    let mut context: ProcessContext = unsafe { std::mem::zeroed() };
    context.sampleRate = sample_rate;
    context
}

/// Refill the preallocated process context in place from the host timeline.
///
/// The `state` flags say which fields carry meaning, so a plugin does not read
/// an unset field as a real value — a zero tempo is the difference between "no
/// timeline" and "stopped at zero BPM".
pub(super) fn fill_process_context(
    target: &mut ProcessContext,
    source: HostTransport,
    sample_rate: f64,
) {
    let mut state = StatesAndFlags_::kTempoValid
        | StatesAndFlags_::kTimeSigValid
        | StatesAndFlags_::kProjectTimeMusicValid;
    if source.is_playing {
        state |= StatesAndFlags_::kPlaying;
    }

    // The flag constants are `c_int` on Windows and `c_uint` elsewhere, while
    // the field is always `u32`; reinterpreting the bytes is the same bits.
    target.state = u32::from_ne_bytes(state.to_ne_bytes());
    target.sampleRate = sample_rate;
    target.projectTimeSamples = (source.song_pos_seconds * sample_rate) as i64;
    target.projectTimeMusic = source.song_pos_beats;
    target.tempo = source.tempo;
    target.timeSigNumerator = int32::from(source.time_sig_num);
    target.timeSigDenominator = int32::from(source.time_sig_denom);
    // Bar position, cycle and SMPTE are not modelled by the host yet; their
    // flags are deliberately absent above so these read as unknown rather than
    // as a loop from bar zero to bar zero.
    target.barPositionMusic = 0.0;
    target.cycleStartMusic = 0.0;
    target.cycleEndMusic = 0.0;
}
