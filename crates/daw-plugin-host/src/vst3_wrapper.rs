//! Hosting one VST3 plugin instance behind the format-neutral seam.
//!
//! Flow: open the module → `IPluginFactory::createInstance` for the class the
//! descriptor names → `IComponent::initialize` → find or create the paired
//! `IEditController` → connect them → `setupProcessing` → `setActive(true)` →
//! `setProcessing(true)` on the processing thread → `IAudioProcessor::process`.
//! The processing thread is the audio thread, or an offline instance's render
//! thread. Two control-path exceptions, each made under the exclusive access
//! seam so no processing thread is inside the plugin: a forced stop before a
//! lifecycle call, and the zero-sample parameter flush of an idle instance,
//! which enters and leaves the processing state around its one `process`.
//!
//! RT-safety: every buffer, parameter queue, bus array and event the processing
//! thread hands the plugin is allocated while activating — including the
//! per-bus storage the negotiated layout sizes — and refilled in place.
//! `process` takes no lock, allocates nothing, and performs no I/O.

use crate::held_host_writes::HeldHostWrites;
use crate::output_notes::{OutputNoteProducer, OutputNoteQueue, OUTPUT_NOTE_CAPACITY};
use crate::parameter_events::PluginParameterEventQueue;
use crate::params::PluginParameter;
use crate::traits::{
    signal_pending_process_refusal, signal_pending_service_change, AudioPlugin, AudioPort,
    AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortLayoutUnavailable,
    AudioPortRole, EditorWindowResizer, HostMidiEvent, HostMidiMessage, HostParameterUpdate,
    HostTransport, HostedDetectorBinding, HostedPluginRuntime, LatencyChangeNotifier, PluginError,
    PluginHostRequestNotifier, ProcessMode, ProcessingGate, ProgrammeBinding, ServiceChange,
    Vst3LiveAudioPortId, DEFAULT_EDITOR_CONTENT_SCALE, MAX_MIDI_EVENTS_PER_BLOCK,
};
use crate::vst3_bus_layout::{
    activate_audio_buses, negotiate_bus_layout, readback_matches, silent_channel_flags,
    validate_process_bus_widths, BusDirection, BusGeometry, BusLayout, BusLayoutError,
    HOST_CHANNELS,
};
use crate::vst3_class_id::{same_class_id, ClassIdError};
use crate::vst3_editor::{
    plugin_offers_an_editor, EditorError, EditorSession, EditorSize, Vst3Editor,
};
use crate::vst3_host::{
    accepted_processor_report, read_string128, MessageTarget, Vst3HostContext, Vst3HostState,
    COMPONENT_RESTART_FLAGS, MAX_PARAMETER_GESTURES,
};
use crate::vst3_midi_mapping::MidiControllerAssignments;
use crate::vst3_module::{ModuleError, Vst3Module};
use crate::vst3_scanner::{category_from_vst3_sub_categories, split_sub_categories};
use std::cell::Cell;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use vst3::Steinberg::Vst::{
    AudioBusBuffers, BusDirections_, Event, Event_::EventTypes_, Event__type0, IAudioProcessor,
    IAudioProcessorTrait, IComponent, IComponentTrait, IConnectionPoint, IConnectionPointTrait,
    IEditController, IEditControllerTrait, IEventList, IEventListTrait, IMessage, IParamValueQueue,
    IParamValueQueueTrait, IParameterChanges, IParameterChangesTrait, MediaTypes_, NoteOffEvent,
    NoteOnEvent, ParamID, ParamValue, ParameterInfo, ParameterInfo_::ParameterFlags_,
    ProcessContext, ProcessContext_::StatesAndFlags_, ProcessData, ProcessModes_, ProcessSetup,
    RestartFlags_, String128, SymbolicSampleSizes_,
};
use vst3::Steinberg::{
    int32, int64, kInvalidArgument, kNotImplemented, kOutOfMemory, kResultFalse, kResultOk,
    tresult, IBStream, IBStreamTrait, IBStream_::IStreamSeekMode_, IPluginBaseTrait,
    IPluginFactory, IPluginFactory2, IPluginFactory2Trait, IPluginFactoryTrait, TUID,
};
use vst3::{Class, ComPtr, ComRef, ComWrapper, Interface};

pub use crate::vst3_class_id::{format_class_id, parse_class_id};

/// Largest block this host hands a plugin, and the `maxSamplesPerBlock` every
/// instance is set up with. One figure for both wrapper formats, owned by the
/// CLAP wrapper's declaration.
use crate::clap_wrapper::MAX_BUFFER;
/// Channels the seam carries, and therefore the scratch a main bus is mapped
/// onto. The negotiated bus layout decides how many of them a given plugin
/// actually reads or writes.
const CHANNELS: usize = HOST_CHANNELS;
/// Distinct parameters whose value can reach a plugin in one block.
const MAX_PARAMETER_QUEUES: usize = 64;
/// How many deactivate/reactivate/re-query passes one `poll_latency_change`
/// makes before it stops chasing a plugin that re-flags from inside its own
/// activation. Mirrors the CLAP backend's cap for the same reason.
const MAX_LATENCY_REQUERY_PASSES: u32 = 4;
/// How many reactivation cycles one `apply_component_restart` runs before it
/// stops chasing a plugin that asks for another from inside the last one.
/// Bounded for the reason `MAX_LATENCY_REQUERY_PASSES` is.
const MAX_COMPONENT_RESTART_PASSES: u32 = 4;
/// Consecutive blocks in which a refused `setProcessing(1)` is retried before
/// the slot settles on passing audio through.
///
/// A plugin that will not enter the processing state is not going to change its
/// mind on the next buffer, and asking it 47 000 times a minute is a call into
/// third-party code on the audio thread for an answer already given. Bounded
/// for the same reason `MAX_LATENCY_REQUERY_PASSES` is.
const MAX_PROCESSING_START_REFUSALS: u32 = 8;
/// The most bytes a plugin may write into one host state stream.
///
/// `write` is reached from third-party code across the COM boundary and its
/// length argument is the plugin's own, so it is untrusted: with no ceiling a
/// plugin that reports a nonsense length turns a preset save into an
/// out-of-memory abort of the whole application. 256 MiB is orders of magnitude
/// above any real plugin state and still far below what refusing would cost a
/// legitimate one.
const MAX_STREAM_BYTES: usize = 256 * 1024 * 1024;
/// Maximum byte length of a formatted layout-refusal line, keeping the
/// trailing block-handling suffix intact even for oversized plugin names.
pub const MAX_LAYOUT_REFUSAL_LINE_BYTES: usize = 300;

/// Magic and version of the container that carries a VST3 instance's two state
/// chunks as the one opaque blob the seam persists.
const STATE_MAGIC: &[u8; 4] = b"SDV3";
const STATE_VERSION: u16 = 1;
const STATE_HEADER_BYTES: usize = 14;

mod connection;
mod error;
mod factory;
mod host_events;
mod host_parameter_changes;
mod host_stream;
mod instance;
mod parameters;
mod processing;
mod replay;
mod state;
mod wrapper;

pub use error::Vst3Error;
pub use factory::{class_is_instrument, class_name, factory_declares_class};
pub use host_stream::HostStream;
pub use instance::{PreparedVst3Detector, Vst3Instance};
pub use parameters::{read_parameter_text, read_parameters};
#[doc(hidden)]
pub use replay::{
    Vst3ReplayCuts, Vst3ReplayEndpoint, Vst3ReplayOutcome, Vst3ReplayRequest, Vst3ValidityFence,
    Vst3WriteFence, Vst3WriteTurn,
};
pub use state::{decode_state, encode_state};
pub use wrapper::{Vst3ControllerCohort, Vst3ForwardedTarget, Vst3Wrapper};

use connection::ConnectionProxyPair;
use error::truncate_utf8_with_ellipsis;
use factory::{bundle_name, non_empty};
use host_events::*;
use host_parameter_changes::*;
use host_stream::{read_chunk, write_chunk};
use instance::DetectorConfiguration;
use parameters::read_only_parameter_ids;
use processing::*;

#[cfg(any(test, feature = "engine-owned-command-fixture"))]
mod tests;

#[cfg(feature = "engine-owned-command-fixture")]
#[doc(hidden)]
pub use tests::{native_vst3_command_fixture, NativeVst3CommandFixture};
