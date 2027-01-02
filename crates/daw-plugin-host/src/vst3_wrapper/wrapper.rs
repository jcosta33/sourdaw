//! The wrapper module root: the activated instance and its behavior groups.

use super::*;

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------
/// A loaded, activated VST3 plugin, in the vocabulary the seam speaks.
///
/// Field order is drop order: the wrapper's own `Drop` leaves the processing and
/// active states before `instance` releases the plugin.
pub struct Vst3Wrapper {
    /// The open editor, if one is. First field because it holds objects the
    /// plugin's controller created, and those must be released before `instance`
    /// terminates the plugin that owns them.
    editor: Option<Vst3Editor>,
    pub(super) processor: Option<ComPtr<IAudioProcessor>>,
    pub(super) instance: Vst3Instance,

    /// Whether the plugin offers an editor, as answered once by its own
    /// `createView`. Cached because that answer costs a real view creation and
    /// the question is asked on every editor open, every capability report and
    /// every close.
    has_editor: OnceLock<bool>,
    /// How the host resizes the window an editor is drawn into, once it has told
    /// the backend. Held here rather than in the editor because it is installed
    /// before the editor exists.
    editor_window: Option<EditorWindowResizer>,
    /// The display scale the host window an editor will be parented into runs
    /// at, as the shell measured it. Held here for the same reason the resizer
    /// is: it is stated before the editor exists.
    editor_scale: f64,

    descriptor_id: String,
    sample_rate: f64,
    /// The `ProcessModes_` value this instance was built with, stated in every
    /// `setupProcessing` and every `ProcessData`. Held as the format's own
    /// value so a block reads a field rather than converting one.
    process_mode: int32,
    pub(super) activated: bool,
    accepts_midi: bool,
    pub(super) processing: Arc<ProcessingGate>,

    /// Preallocated audio scratch. The plugin is handed pointers into these.
    input_scratch: Box<[[f32; MAX_BUFFER]; CHANNELS]>,
    output_scratch: Box<[[f32; MAX_BUFFER]; CHANNELS]>,
    parameter_changes: ComWrapper<HostParameterChanges>,
    event_list: ComWrapper<HostEventList>,
    /// The `outputParameterChanges` list: what the processor reports back.
    output_parameter_changes: ComWrapper<HostParameterChanges>,
    output_events: ComWrapper<HostOutputEventList>,
    output_note_producer: OutputNoteProducer,
    /// The notes the plugin produced, for the control path to drain.
    output_notes: Arc<OutputNoteQueue>,
    /// The plugin's read-only parameters — meters and readouts — in ascending
    /// order, so a block can tell a readout from a value without asking the
    /// controller. Read at construction, on a component reload, and after
    /// `kParamTitlesChanged` or `kMidiCCAssignmentChanged`.
    pub(super) read_only_parameters: Vec<ParamID>,
    process_context: Box<ProcessContext>,
    has_transport: bool,
    /// Scratch the audio thread drains editor gestures into, so draining costs
    /// no allocation.
    gesture_scratch: Box<[HostParameterUpdate; MAX_PARAMETER_QUEUES]>,
    /// The writes of failed `process` calls, waiting for a call to succeed.
    /// Apart from the gesture queue, which holds what no block has carried:
    /// whatever waits there for one of these parameters is newer.
    failed_writes: HeldHostWrites,
    parameter_update_origins: [HostParameterOrigin; MAX_PARAMETER_QUEUES],
    parameter_update_origin_count: usize,
    gesture_origins: [HostParameterOrigin; MAX_PARAMETER_QUEUES],
    /// The parameters the staged block resends from `failed_writes`;
    /// `resent_count` are live.
    resent: Box<[ParamID; MAX_PARAMETER_GESTURES]>,
    resent_count: usize,
    /// Which parameter each MIDI controller, the pitch wheel and channel
    /// pressure drive, as the plugin's `IMidiMapping` answered on the control
    /// path, read whenever `read_only_parameters` is.
    midi_controller_assignments: MidiControllerAssignments,
    /// The block's mapped channel messages, `(parameter, offset, value)`,
    /// waiting for the parameter list to be staged; `midi_parameter_count`
    /// are live.
    midi_parameter_scratch: Box<[(ParamID, u32, ParamValue); MAX_MIDI_EVENTS_PER_BLOCK]>,
    midi_parameter_count: usize,

    /// The audio buses this instance runs with, agreed at activation.
    pub(super) bus_layout: BusLayout,
    input_programme: Option<ProgrammeBinding>,
    detector: Option<(usize, Vst3LiveAudioPortId)>,
    detector_scratch: Box<[f32; MAX_BUFFER]>,
    output_programme: Option<ProgrammeBinding>,
    aux_outputs: Box<Vst3AuxOutputState>,
    audio_ports: Result<Vec<AudioPort>, AudioPortLayoutUnavailable>,
    /// Bitmasks of audio buses previously activated by this host (`1u64 << index`),
    /// preserved across `setActive(0)` restarts and mid-pass errors because VST3
    /// `setActive(0)` does not reset per-bus activation state.
    active_input_buses: u64,
    active_output_buses: u64,
    input_bus_buffers: ProcessBusBuffers,
    output_bus_buffers: ProcessBusBuffers,
    /// Consecutive blocks in which the plugin has refused to start processing.
    processing_start_refusals: u32,
    /// The gate's start request those refusals answered. A later one is a new
    /// episode with a fresh retry budget. Audio thread plain write.
    refused_start_request: u32,
    /// Whether the plugin has refused a `process` call. Raised by the audio
    /// thread, which may not allocate or take the I/O lock, and read by the
    /// control path, which is the only thread that may report it.
    pub(super) process_refused: bool,
    /// Whether a block passed through untouched because the plugin was not in
    /// the processing state while the host wanted it there — its start was
    /// refused. A requested stop is not this. Raised by the audio thread, read
    /// by the control path, like the process-failure latch above. The block is
    /// still passed through: only a caller that needs every block processed
    /// (an offline print) refuses on it. Never cleared: it records that a block
    /// was passed, not that a refusal stands now.
    processing_start_refused: bool,
    /// Whether a block has found a refusal that still stands, which raised the
    /// service hint once. Cleared when the start succeeds, or when a block or a
    /// service check finds the host no longer wants processing: the block raises
    /// the hint so the control path retracts the refusal, and the check is that
    /// retraction. The control path reads it to say whether the slot is out of
    /// service now. A plain bool: the service check holds the wrapper
    /// exclusively, so no block runs beside it.
    start_refusal_signalled: bool,
    /// Whether that refusal has already been reported. A plugin that refuses
    /// every block would otherwise print once per control visit for the rest of
    /// the session.
    process_refusal_reported: bool,
    /// Whether lost parameter edits have already been reported.
    dropped_edits_reported: bool,
    /// Whether lost processor reports have already been reported.
    dropped_reports_reported: bool,
    /// The restart flags this host does not act on, as last reported. Held so a
    /// flag word that stops growing stops printing.
    reported_restart_flags: int32,
    /// Why the instance is out of service after a component restart left it
    /// with buses this host cannot route. While set the instance is inactive
    /// and every block is handled as for a failed slot, never processed with
    /// the geometry it had before the restart.
    layout_refusal: Option<String>,
    /// Whether that refusal has already been reported.
    layout_refusal_reported: bool,
    /// The out-of-service reason this wrapper last answered `take_service_change`
    /// with, so a state it already published is not published again.
    published_out_of_service: Option<String>,
    /// Whether the factory calls this class an instrument. Copied off the
    /// instance at activation so the audio thread reads a plain bool.
    is_instrument: bool,
}

// SAFETY: beyond the `Vst3Instance` it owns, the fields are COM pointers, boxed
// scratch and host objects built on `Cell`s, all owned here. The type does not
// pin itself to a thread; it holds because the embedding host constructs and
// drops it on its UI thread and reaches it otherwise only through its exclusive
// access seam (`SharedHostedPlugin` in `sourdaw-native`).
unsafe impl Send for Vst3Wrapper {}
// SAFETY: `&self` methods call into the plugin (`get_parameters`, `get_state`,
// `deliver_deferred_messages`, `latency_samples`, `tail_samples`) and the event
// and parameter lists are `Cell`-based, so shared access from two threads at
// once is not sound from this type alone. It holds because the embedding host's
// access seam serialises every reference, shared or exclusive, to one holder.
unsafe impl Sync for Vst3Wrapper {}

mod aux_outputs;
mod editor;
mod lifecycle;
mod processing;
mod refusal;
mod restart;
mod seam;
mod staging;

pub(in crate::vst3_wrapper) const MAX_VST3_AUX_OUTPUTS: usize = 2;

#[derive(Clone, Copy)]
pub(in crate::vst3_wrapper) struct ActiveVst3AuxOutput {
    pub(super) row: usize,
    pub(super) identity: Vst3LiveAudioPortId,
    pub(super) channels: usize,
}

pub(in crate::vst3_wrapper) struct Vst3AuxOutputState {
    pub(super) generation: u64,
    pub(super) active: [Option<ActiveVst3AuxOutput>; MAX_VST3_AUX_OUTPUTS],
    pub(super) scratch: [[[f32; MAX_BUFFER]; CHANNELS]; MAX_VST3_AUX_OUTPUTS],
}

impl Vst3AuxOutputState {
    pub(super) fn new() -> Box<Self> {
        Box::new(Self {
            generation: 0,
            active: [None; MAX_VST3_AUX_OUTPUTS],
            scratch: [[[0.0; MAX_BUFFER]; CHANNELS]; MAX_VST3_AUX_OUTPUTS],
        })
    }
}
