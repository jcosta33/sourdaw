use std::fmt;

use daw_dsp::grinder::nam::NamAdmissionError;
use daw_dsp::toaster::transient::TransientShaperError;
use daw_engine::offline::OfflineCommandError;
use daw_engine::timeline::TimelineRtDiagnosticsSnapshot;

use crate::commands::engine_transport::TransportMapsRefusal;
use crate::commands::levain::LevainBankError;
use crate::commands::offline_plugins::OfflineRenderError;
use crate::commands::timeline_sample_lifecycle::TimelineMaterialError;

use super::{MappingFault, QueueCapacityRefusal, ValueRefusal};

/// Why the graph surface refused a batch, a command, or a helper's input.
///
/// A refusal that names the command carrying it either has a `command` field
/// or is wrapped in [`GraphRefusal::WithCommand`]; one about a device is
/// wrapped in [`GraphRefusal::ForDevice`] where the text prefixes the device.
#[derive(Debug)]
pub(crate) enum GraphRefusal {
    Value(ValueRefusal),
    QueueCapacity(QueueCapacityRefusal),
    Mapping(MappingFault),
    /// `{command}: {reason}`.
    WithCommand {
        command: &'static str,
        reason: Box<GraphRefusal>,
    },
    /// `device '{device_id}' {reason}`.
    ForDevice {
        device_id: String,
        reason: Box<GraphRefusal>,
    },
    /// Every refused command of one batch, by index.
    Commands(Vec<(usize, GraphRefusal)>),
    LockPoisoned {
        lock: &'static str,
        cause: String,
    },
    /// A poisoned mutex reported by its poison error's text alone.
    Poisoned {
        cause: String,
    },
    /// A refusal from the timeline-material lifecycle.
    TimelineMaterial(TimelineMaterialError),
    /// A levain bank build's refusal.
    LevainBank(LevainBankError),
    /// A refusal from the offline render's plugin instances or its cancel.
    OfflineRender(OfflineRenderError),
    OfflineCommand(OfflineCommandError),
    OfflineDroppedCommands {
        diagnostics: TimelineRtDiagnosticsSnapshot,
    },
    /// The engine refused scheduled notes after admission: the print would
    /// carry them as rests.
    OfflineDroppedMidi {
        batches_refused: u64,
        event_buffer_overflows: u64,
    },
    TransientShaper(TransientShaperError),
    InvalidBatch(serde_json::Error),
    CorrelationMalformed(serde_json::Error),
    CorrelationStale {
        app_revision: u64,
        runtime_revision: u64,
    },
    ResultNotSerialized(serde_json::Error),
    UnsupportedSchemaVersion {
        schema_version: u32,
    },
    BatchTooLarge {
        commands: usize,
    },
    TimelineOwnedElsewhere,
    TimelineLeaseRequired,

    ClapAuxEndpoint,
    ClapAuxUnavailable,
    HostedTouchUnavailable(&'static str),
    ClapAuxCapacity,
    ClapAuxCommonInstrument,
    ClapAuxDuplicatePort,
    ClapAuxDisconnectScope,
    ClapAuxRequiresStopped,
    ClapAuxRequiresPlaying,
    ClapAuxStandalone,
    ClapAuxOffline,
    Vst3AuxSetup(String),

    DetectorEndpoint,
    DetectorStale,
    DetectorPort,
    DetectorUnavailable,
    DetectorDuplicate,
    DetectorRequiresStopped,
    ProjectClapDetectorStandalone,
    DetectorArrival,
    DetectorScheduledOnly,
    DetectorOfflinePort,
    DetectorOfflineVst3,
    DetectorVst3Standalone,
    DetectorVst3Busy,
    DetectorVst3Setup(String),

    PreviewTargetOffStrip,
    PreviewTargetNotGrandBoule,
    PreviewIncarnationUnavailable,
    PreviewGenerationStale,
    PreviewLiveOnly,
    PreviewNoteOutOfRange,
    PreviewVelocityOutOfRange,
    InputMonitorLiveOnly,
    TransportMaps(TransportMapsRefusal),
    TransportMapsLiveOnly,
    InputMonitorNeedsCarriedTrack {
        track_id: String,
    },

    NamAdmission(NamAdmissionError),
    NamPayloadLimit,
    NamTooManyRequests,
    NamRequiresPlainGrinder,
    NamByteSumOverflow,
    NamTransactionByteLimit,
    NamTargetMissing,
    NamTargetGenerationMismatch,
    NamRequestCommandAbsent,
    NamSampleRateMismatch,
    NamReservationAbsent,
    NamPlanAbsent,
    NamInitialBodyAbsent,
    NamReplacementCommandAbsent,
    NamReceiptMetadataLimit,
    NamRequiresSchemaVersion2,
    NamOfflineGated,

    RecordParameterCeiling {
        parameters: usize,
    },
    BatchParameterCeiling {
        parameters: usize,
    },

    UnknownStrip {
        command: &'static str,
        strip_id: String,
    },
    UnknownBus {
        command: &'static str,
        bus_id: String,
    },
    UnknownDevice {
        command: &'static str,
        device_id: String,
    },
    DeviceNotOnStrip {
        command: &'static str,
        device_id: String,
        strip_id: String,
    },
    StripExists {
        command: &'static str,
        strip_id: String,
    },
    TrackCapacity,
    BusCapacity,
    VcaExists {
        command: &'static str,
        vca_id: String,
    },
    UnknownVca {
        command: &'static str,
        vca_id: String,
    },
    VcaCapacity,
    VcaGainRange {
        command: &'static str,
    },
    NegativeVcaMultiplier {
        command: &'static str,
    },
    ChainExceeds {
        command: &'static str,
        max: usize,
    },
    ClosesCycle {
        command: &'static str,
        strip_id: String,
    },
    RouteTargetUnknown {
        strip_id: String,
    },
    AlreadySends {
        track_id: String,
        bus_id: String,
    },
    SendCapacity {
        track_id: String,
    },
    SendTargetIsTrack {
        bus_id: String,
    },
    NoSend {
        command: &'static str,
        track_id: String,
        bus_id: String,
    },
    ChainAtCapacity {
        track_id: String,
    },
    VcaMultiplierRange,

    NoNoteStore {
        command: &'static str,
        device_id: String,
    },
    /// A raw channel message was aimed at a device the engine does not host as
    /// a plugin: a built-in body voices keys alone, so it would take the
    /// message for something else.
    NotHostedDevice {
        command: &'static str,
        device_id: String,
    },
    ProbabilityOutOfRange {
        probability: f64,
    },
    NoteUnaddressable {
        command: &'static str,
        note: u8,
    },
    ChannelUnaddressable {
        command: &'static str,
        channel: i16,
    },
    /// More note events scheduled at one device than its store may hold: in
    /// one batch, or across an offline render's whole batch.
    MidiNoteCeiling {
        notes: usize,
        ceiling: usize,
    },
    VelocityOutOfRange {
        velocity: u8,
    },
    ControllerOutOfRange {
        controller: u8,
    },
    ControllerValueOutOfRange {
        value: u8,
    },
    /// A scheduled channel message carrying a number MIDI has no room for:
    /// a controller or 7-bit value past 127, a bend past 16383.
    ChannelMessageOutOfRange {
        command: &'static str,
        what: &'static str,
        value: u16,
        max: u16,
    },
    /// A chase carrying controller 120 through 127: a channel mode message
    /// acts on the instrument rather than describing stored state, so a
    /// chase never carries one.
    ChasedChannelMode {
        command: &'static str,
        controller: u16,
    },
    /// A release of live holds that names no hold: an empty list releases
    /// nothing, and an absent one means every hold, so the empty list is a
    /// producer's mistake rather than a request.
    NoLiveHoldNamed,
    ClearWindowInverted {
        from_frame: u64,
        to_frame: u64,
    },
    MasterGainNegative,
    InvalidPanLaw {
        pan_law_db: f64,
    },

    NotHostedParameterId {
        parameter_id: String,
    },
    NoNativeAddress {
        parameter_id: String,
    },
    GrinderModelUnknownDevice,
    GrinderModelTargetMismatch,
    GrinderPresetParameterCeiling {
        parameters: usize,
    },
    GrinderPresetUnknownParameter {
        parameter_id: String,
    },
    GrinderPresetInvalidDefaults,
    HostedParametersElsewhere {
        device_id: String,
    },
    HostedBypassElsewhere {
        device_id: String,
    },
    NotBacteria {
        device_id: String,
    },
    ModAssignmentRowCeiling {
        rows: usize,
    },
    ModSourceUnknown {
        source_id: u8,
    },
    ModTargetUnknown {
        target_param: u16,
    },

    ExternalPluginUnbound {
        device_id: String,
    },
    NoNativeRealisation {
        device_id: String,
        device_type: String,
    },
    NotInstrumentParameterName {
        device_id: String,
        key: String,
    },
    FractionalProofParameter {
        device_id: String,
        key: String,
    },
    ProofParameterRefused {
        device_id: String,
        key: String,
    },
    DuplicateProofModuleOrder {
        device_id: String,
    },
    NoProofParameter {
        device_id: String,
        key: String,
    },
    NoTransientShaperParameter {
        device_id: String,
        key: String,
    },
    NoStockEqParameter {
        device_id: String,
        key: String,
    },
    NoStockFilterParameter {
        device_id: String,
        key: String,
    },
    NoStockGainParameter {
        device_id: String,
        key: String,
    },
    NoStockModulationParameter {
        device_id: String,
        key: String,
    },
    NoStockScalarParameter {
        device_id: String,
        key: String,
    },
    KneadUnmapped {
        device_id: String,
        key: String,
    },
    HostedInstanceAlreadyInChain {
        instance_id: String,
    },
    HostedInstanceNotAttached {
        device_id: String,
        instance_id: String,
    },
    DeviceAlreadyInChain {
        device_id: String,
    },
    ModAssignmentsNotBacteria {
        device_id: String,
        device_type: String,
    },
    CrumbsNotAttached {
        device_id: String,
    },
    TooManyModAssignments {
        device_id: String,
        rows: usize,
    },
    LevainNoBank {
        device_id: String,
    },
    LevainBankUnregistered {
        device_id: String,
        bank_key: String,
    },
    ChainSlotBudget {
        device_id: String,
    },

    GateWriteShapeUnsupported {
        gate: &'static str,
    },
    RampLandsBeforeStart,
    SmoothedWriteUnsupported,

    ClipOnBus {
        track_id: String,
    },
    ClipCapacity {
        track_id: String,
    },
    ClipRateNotPositive {
        rate: f64,
    },
    ClipRateUnrenderable,
    ClipGainNegative,
    FadeInBeforeStart,
    FadeOutAfterEnd,
    ClipWindowFrameInvalid {
        field: &'static str,
        value: f64,
    },
    ClipWindowEmpty {
        from_frame: u64,
        to_frame: u64,
    },
    ClipWindowPastParent {
        to_frame: u64,
        parent_length: u64,
    },
    ClipWindowSampleRate {
        window_rate: f64,
        engine_rate: f32,
    },
    ClipWindowWithEnvelope,

    PcmNotWholeFrames {
        pcm_len: usize,
        channels: usize,
    },
    PcmEmpty,
    PcmTooLong {
        frames: usize,
    },

    OfflineSampleRateOutOfRange {
        sample_rate: f64,
    },
    OfflineFrameCountZero,
    OfflineFrameCountTooLarge {
        frames: usize,
    },
    /// The requested frames fit the ceiling, the compensation head rendered
    /// ahead of them does not.
    OfflineHeadPastCeiling {
        frames: usize,
        head_frames: usize,
    },
}

impl GraphRefusal {
    pub(crate) fn with_command(command: &'static str, reason: impl Into<Self>) -> Self {
        Self::WithCommand {
            command,
            reason: Box::new(reason.into()),
        }
    }

    pub(crate) fn for_device(device_id: &str, reason: impl Into<Self>) -> Self {
        Self::ForDevice {
            device_id: device_id.to_string(),
            reason: Box::new(reason.into()),
        }
    }

    pub(crate) fn lock_poisoned(lock: &'static str, cause: &impl fmt::Display) -> Self {
        Self::LockPoisoned {
            lock,
            cause: cause.to_string(),
        }
    }
}

impl From<ValueRefusal> for GraphRefusal {
    fn from(refusal: ValueRefusal) -> Self {
        Self::Value(refusal)
    }
}

impl From<QueueCapacityRefusal> for GraphRefusal {
    fn from(refusal: QueueCapacityRefusal) -> Self {
        Self::QueueCapacity(refusal)
    }
}

impl From<MappingFault> for GraphRefusal {
    fn from(fault: MappingFault) -> Self {
        Self::Mapping(fault)
    }
}

impl From<NamAdmissionError> for GraphRefusal {
    fn from(error: NamAdmissionError) -> Self {
        Self::NamAdmission(error)
    }
}

impl std::error::Error for GraphRefusal {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::OfflineRender(error) => Some(error),
            Self::TimelineMaterial(error) => Some(error),
            Self::LevainBank(error) => Some(error),
            _ => None,
        }
    }
}
