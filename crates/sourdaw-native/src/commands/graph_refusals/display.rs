use std::fmt;

use daw_engine::scheduler::TIMELINE_CHAIN_SLOT_BUDGET;
use daw_engine::timeline::{
    BUILTIN_PARAM_NAME_CAPACITY, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS, MAX_TIMELINE_VCAS,
    MAX_TRACK_CLIPS, MAX_TRACK_SENDS,
};

use crate::commands::graph::{
    BACTERIA_MOD_SOURCE_COUNT, BACTERIA_MOD_TARGET_COUNT, GRAND_BOULE_PREVIEW_LIVE_ONLY,
    MAX_BACTERIA_MOD_ASSIGNMENTS, MAX_BATCH_COMMANDS, MAX_GRINDER_PRESET_PARAMETERS,
    MAX_IMMEDIATE_DEVICE_PARAMETERS, MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH,
    MAX_MIDI_CONTROLLER, MAX_MIDI_CONTROLLER_VALUE, MAX_MIDI_VELOCITY, MAX_OFFLINE_RENDER_FRAMES,
    OFFLINE_RENDER_HEAD_PAST_CEILING, OFFLINE_RENDER_SAMPLE_RATES, TRANSPORT_MAPS_LIVE_ONLY,
};

use super::GraphRefusal;

impl fmt::Display for GraphRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Value(refusal) => refusal.fmt(f),
            Self::QueueCapacity(refusal) => refusal.fmt(f),
            Self::Mapping(fault) => fault.fmt(f),
            Self::WithCommand { command, reason } => write!(f, "{command}: {reason}"),
            Self::ForDevice { device_id, reason } => write!(f, "device '{device_id}' {reason}"),
            Self::Commands(refusals) => {
                for (position, (index, reason)) in refusals.iter().enumerate() {
                    if position > 0 {
                        f.write_str("; ")?;
                    }
                    write!(f, "commands[{index}]: {reason}")?;
                }
                Ok(())
            }
            Self::LockPoisoned { lock, cause } => write!(f, "Failed to lock {lock}: {cause}"),
            Self::Poisoned { cause } => f.write_str(cause),
            Self::TimelineMaterial(refusal) => refusal.fmt(f),
            Self::LevainBank(refusal) => refusal.fmt(f),
            Self::OfflineRender(error) => error.fmt(f),
            Self::OfflineCommand(error) => error.fmt(f),
            Self::OfflineDroppedCommands { diagnostics } => write!(
                f,
                "offline-render-dropped-commands: the engine refused part of the batch after \
                 admission ({diagnostics:?}); the output is not the batch and is discarded"
            ),
            Self::OfflineDroppedMidi {
                batches_refused,
                event_buffer_overflows,
            } => write!(
                f,
                "offline-render-dropped-midi: the engine refused scheduled notes after \
                 admission (note-store batch refusals: {batches_refused}, event-buffer \
                 overflows: {event_buffer_overflows}); the output is not the batch and is \
                 discarded"
            ),
            Self::TransientShaper(error) => error.fmt(f),
            Self::InvalidBatch(error) => write!(f, "Invalid graph command batch: {error}"),
            Self::CorrelationMalformed(error) => write!(f, "correlation-malformed: {error}"),
            Self::CorrelationStale {
                app_revision,
                runtime_revision,
            } => write!(
                f,
                "correlation-stale — the batch was built against live-engine revision \
                 {app_revision}, but the engine is at revision {runtime_revision}; the batch \
                 lost its race and refuses before the graph changes"
            ),
            Self::ResultNotSerialized(error) => write!(f, "Result did not serialize: {error}"),
            Self::UnsupportedSchemaVersion { schema_version } => write!(
                f,
                "unsupported schemaVersion {schema_version} (this backend speaks 1 and model \
                 wire 2)"
            ),
            Self::BatchTooLarge { commands } => write!(
                f,
                "batch carries {commands} commands, past the ceiling of {MAX_BATCH_COMMANDS}"
            ),
            Self::TimelineOwnedElsewhere => {
                f.write_str("Timeline graph belongs to another project owner")
            }
            Self::TimelineLeaseRequired => {
                f.write_str("Graph batch requires a timeline material lease")
            }

            Self::ClapAuxEndpoint => f.write_str("The CLAP instrument or receiving Bus is absent from the native graph"),
            Self::ClapAuxCapacity => f.write_str("Only two CLAP auxiliary returns can be connected"),
            Self::ClapAuxCommonInstrument => f.write_str("Connect both auxiliary returns to outputs on the same activated CLAP instrument"),
            Self::ClapAuxDuplicatePort => f.write_str("This CLAP output is already assigned to another Bus"),
            Self::ClapAuxDisconnectScope => f.write_str("Disconnect a CLAP auxiliary return by Bus and current engine incarnation"),
            Self::HostedTouchUnavailable(reason) => f.write_str(reason),
            Self::ClapAuxUnavailable => f.write_str("The selected CLAP auxiliary output is stale or unavailable. Select a current mono or stereo output"),
            Self::ClapAuxRequiresStopped => f.write_str("CLAP auxiliary returns require a settled stopped transport"),
            Self::ClapAuxRequiresPlaying => f.write_str("The native playback graph is still settling. Try disconnecting the CLAP return again."),
            Self::ClapAuxStandalone => f.write_str("A CLAP auxiliary return must be changed after the native topology has settled"),
            Self::ClapAuxOffline => f.write_str("Offline rendering does not support CLAP auxiliary returns"),
            Self::Vst3AuxSetup(reason) => write!(f, "VST3 auxiliary output setup failed: {reason}"),
            Self::DetectorEndpoint => f.write_str("Hosted detector source, strip or live effect is absent"),
            Self::DetectorStale => f.write_str("Hosted detector endpoint generation or identity is stale"),
            Self::DetectorPort => f.write_str("Hosted detector needs a unique mono auxiliary input on a stereo effect"),
            Self::DetectorUnavailable => f.write_str("Hosted detector target could not be inspected on the control path"),
            Self::DetectorDuplicate => f.write_str("A hosted detector route is already connected"),
            Self::DetectorRequiresStopped => f.write_str("Hosted detector edits require a settled stopped transport"),
            Self::ProjectClapDetectorStandalone => f.write_str("A saved CLAP detector edit requires a standalone stopped graph command"),
            Self::DetectorArrival => f.write_str("Hosted detector route cannot align this arrival path"),
            Self::DetectorScheduledOnly => {
                f.write_str("Hosted detector routing requires scheduled inputs without capture monitoring")
            }
            Self::DetectorOfflineVst3 => f.write_str("Offline rendering does not support VST3 detector routes"),
            Self::DetectorVst3Standalone => f.write_str("VST3 detector setup requires a standalone graph batch"),
            Self::DetectorVst3Busy => f.write_str("VST3 detector setup and graph publication require exclusive admission"),
            Self::DetectorVst3Setup(reason) => write!(f, "VST3 detector setup failed: {reason}"),
            Self::DetectorOfflinePort => f.write_str("Offline CLAP instance could not resolve the detector input"),

            Self::PreviewTargetOffStrip => {
                f.write_str("Grand Boule preview target is not on the requested strip")
            }
            Self::PreviewTargetNotGrandBoule => {
                f.write_str("Grand Boule preview target is not a Grand Boule device")
            }
            Self::PreviewIncarnationUnavailable => {
                f.write_str("Grand Boule preview engine incarnation is unavailable")
            }
            Self::PreviewGenerationStale => {
                f.write_str("Grand Boule preview target generation is stale")
            }
            Self::PreviewLiveOnly => f.write_str(GRAND_BOULE_PREVIEW_LIVE_ONLY),
            Self::InputMonitorLiveOnly => f.write_str("Track input monitoring needs a live audio device"),
            Self::TransportMaps(refusal) => refusal.fmt(f),
            Self::TransportMapsLiveOnly => f.write_str(TRANSPORT_MAPS_LIVE_ONLY),
            Self::InputMonitorNeedsCarriedTrack { track_id } => {
                write!(f, "Track '{track_id}' needs a carried native rack to monitor input")
            }
            Self::PreviewNoteOutOfRange => {
                f.write_str("Grand Boule preview note must be in A0 through C8")
            }
            Self::PreviewVelocityOutOfRange => {
                f.write_str("Grand Boule preview velocity must be in (0, 1]")
            }

            Self::NamAdmission(error) => error.fmt(f),
            Self::NamPayloadLimit => f.write_str("Native NAM payload identity/byte limit"),
            Self::NamTooManyRequests => {
                f.write_str("Native NAM transaction has too many or duplicate device requests")
            }
            Self::NamRequiresPlainGrinder => {
                f.write_str("Native NAM payload requires a plain built-in Grinder")
            }
            Self::NamByteSumOverflow => f.write_str("Native NAM byte sum overflow"),
            Self::NamTransactionByteLimit => f.write_str("Native NAM transaction byte limit"),
            Self::NamTargetMissing => f.write_str("Native NAM target was removed or not mapped"),
            Self::NamTargetGenerationMismatch => {
                f.write_str("Native NAM target generation mismatch")
            }
            Self::NamRequestCommandAbsent => f.write_str("Native NAM request command absent"),
            Self::NamSampleRateMismatch => {
                f.write_str("Native NAM capture/actual engine sample-rate mismatch")
            }
            Self::NamReservationAbsent => f.write_str("Native NAM reservation absent"),
            Self::NamPlanAbsent => f.write_str("Native NAM preflight plan absent"),
            Self::NamInitialBodyAbsent => f.write_str("Native NAM initial Grinder body absent"),
            Self::NamReplacementCommandAbsent => {
                f.write_str("Native NAM replacement command absent")
            }
            Self::NamReceiptMetadataLimit => f.write_str("Native NAM receipt metadata limit"),
            Self::NamRequiresSchemaVersion2 => {
                f.write_str("Native NAM payload requires schemaVersion 2")
            }
            Self::NamOfflineGated => {
                f.write_str("Imported native NAM is live-only; offline NAM remains gated")
            }

            Self::RecordParameterCeiling { parameters } => write!(
                f,
                "record carries {parameters} parameters, past the ceiling of \
                 {MAX_IMMEDIATE_DEVICE_PARAMETERS}"
            ),
            Self::BatchParameterCeiling { parameters } => write!(
                f,
                "batch carries {parameters} immediate parameters, past the ceiling of \
                 {MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH}"
            ),

            Self::UnknownStrip { command, strip_id } => {
                write!(f, "{command}: unknown strip '{strip_id}'")
            }
            Self::UnknownBus { command, bus_id } => write!(f, "{command}: unknown bus '{bus_id}'"),
            Self::UnknownDevice { command, device_id } => {
                write!(f, "{command}: unknown device '{device_id}'")
            }
            Self::DeviceNotOnStrip {
                command,
                device_id,
                strip_id,
            } => write!(
                f,
                "{command}: device '{device_id}' is not on strip '{strip_id}'"
            ),
            Self::StripExists { command, strip_id } => {
                write!(f, "{command}: strip id '{strip_id}' already exists")
            }
            Self::TrackCapacity => write!(
                f,
                "create-track-strip: the graph holds its maximum of {MAX_TIMELINE_TRACKS} tracks"
            ),
            Self::BusCapacity => write!(
                f,
                "create-bus-strip: the graph holds its maximum of {MAX_TIMELINE_BUSES} buses"
            ),
            Self::VcaExists { command, vca_id } => {
                write!(f, "{command}: vca id '{vca_id}' already exists")
            }
            Self::UnknownVca { command, vca_id } => {
                write!(f, "{command}: unknown vca '{vca_id}'")
            }
            Self::VcaCapacity => write!(
                f,
                "create-vca-track: the graph holds its maximum of {MAX_TIMELINE_VCAS} VCA tracks"
            ),
            Self::VcaGainRange { command } => {
                write!(f, "{command}: requires a finite nonnegative f32 gain")
            }
            Self::NegativeVcaMultiplier { command } => {
                write!(f, "{command}: vcaMultiplier is negative")
            }
            Self::ChainExceeds { command, max } => {
                write!(f, "{command}: chain exceeds {max} devices")
            }
            Self::ClosesCycle { command, strip_id } => {
                write!(f, "{command}: routing '{strip_id}' there closes a cycle")
            }
            Self::RouteTargetUnknown { strip_id } => {
                write!(
                    f,
                    "route target '{strip_id}' is not a strip this graph holds"
                )
            }
            Self::AlreadySends { track_id, bus_id } => {
                write!(f, "add-send: '{track_id}' already sends to '{bus_id}'")
            }
            Self::SendCapacity { track_id } => write!(
                f,
                "add-send: '{track_id}' holds its maximum of {MAX_TRACK_SENDS} sends"
            ),
            Self::SendTargetIsTrack { bus_id } => write!(
                f,
                "add-send: send target '{bus_id}' is a track, and a native send lands only on \
                 a bus"
            ),
            Self::NoSend {
                command,
                track_id,
                bus_id,
            } => write!(f, "{command}: '{track_id}' has no send to '{bus_id}'"),
            Self::ChainAtCapacity { track_id } => {
                write!(f, "insert-device: the chain on '{track_id}' is at capacity")
            }
            Self::VcaMultiplierRange => {
                f.write_str("set-strip-vca-multiplier requires a nonnegative f32 multiplier")
            }

            Self::NoNoteStore { command, device_id } => {
                write!(f, "{command}: device '{device_id}' holds no note store")
            }
            Self::ProbabilityOutOfRange { probability } => write!(
                f,
                "schedule-midi: probability {probability} is outside 0..=1"
            ),
            Self::NoteUnaddressable { command, note } => {
                write!(f, "{command}: note {note} has no address in the note store")
            }
            Self::ChannelUnaddressable { command, channel } => write!(
                f,
                "{command}: channel {channel} has no address in the note store"
            ),
            Self::MidiNoteCeiling { notes, ceiling } => write!(
                f,
                "schedule-midi: {notes} notes for one device, past the store's ceiling of \
                 {ceiling}"
            ),
            Self::VelocityOutOfRange { velocity } => write!(
                f,
                "send-midi-note: velocity {velocity} is outside 0..={MAX_MIDI_VELOCITY}"
            ),
            Self::ControllerOutOfRange { controller } => write!(
                f,
                "send-midi-control: controller {controller} is outside 0..={MAX_MIDI_CONTROLLER}"
            ),
            Self::ControllerValueOutOfRange { value } => write!(
                f,
                "send-midi-control: value {value} is outside 0..={MAX_MIDI_CONTROLLER_VALUE}"
            ),
            Self::ChannelMessageOutOfRange {
                command,
                what,
                value,
                max,
            } => {
                write!(f, "{command}: {what} {value} is outside 0..={max}")
            }
            Self::ChasedChannelMode {
                command,
                controller,
            } => write!(
                f,
                "{command}: controller {controller} is a channel mode message, which is never chased"
            ),
            Self::NotHostedDevice { command, device_id } => write!(
                f,
                "{command}: device '{device_id}' is not a hosted plugin; a built-in body takes no channel messages"
            ),
            Self::NoLiveHoldNamed => f.write_str(
                "release-live-holds: holds is empty; omit it to release every hold, or name \
                 at least one of sustain, sostenuto, soft, wheel",
            ),
            Self::ClearWindowInverted {
                from_frame,
                to_frame,
            } => write!(
                f,
                "clear-midi: window {from_frame}..{to_frame} ends before it starts"
            ),
            Self::MasterGainNegative => f.write_str("set-master-gain: gain is negative"),
            Self::InvalidPanLaw { pan_law_db } => write!(
                f,
                "set-pan-law: unsupported pan law {pan_law_db} dB (expected 0, -3, -4.5, or -6)"
            ),

            Self::NotHostedParameterId { parameter_id } => write!(
                f,
                "write-device-parameter: parameter '{parameter_id}' is not a hosted plugin \
                 parameter id"
            ),
            Self::NoNativeAddress { parameter_id } => write!(
                f,
                "write-device-parameter: parameter '{parameter_id}' has no native address"
            ),
            Self::GrinderModelUnknownDevice => f.write_str("set-grinder-model: unknown device"),
            Self::GrinderModelTargetMismatch => {
                f.write_str("set-grinder-model: target is not the requested Grinder")
            }
            Self::GrinderPresetParameterCeiling { parameters } => write!(
                f,
                "set-grinder-model: preset carries {parameters} parameters, past the ceiling of {MAX_GRINDER_PRESET_PARAMETERS}"
            ),
            Self::GrinderPresetUnknownParameter { parameter_id } => write!(
                f,
                "set-grinder-model: unknown Grinder preset parameter '{parameter_id}'"
            ),
            Self::GrinderPresetInvalidDefaults => {
                f.write_str("set-grinder-model: preset default resets must name unique supported parameters")
            }
            Self::HostedParametersElsewhere { device_id } => write!(
                f,
                "set-device-parameters: device '{device_id}' is an externally hosted plugin, \
                 whose parameters take the plugin host's own control path"
            ),
            Self::HostedBypassElsewhere { device_id } => write!(
                f,
                "set-device-bypass: device '{device_id}' is an externally hosted plugin, \
                 whose bypass takes the plugin host's own control path"
            ),
            Self::NotBacteria { device_id } => write!(
                f,
                "set-device-mod-assignments: device '{device_id}' is not a bacteria device"
            ),
            Self::ModAssignmentRowCeiling { rows } => write!(
                f,
                "set-device-mod-assignments: batch carries {rows} rows, past the ceiling of \
                 {MAX_BACTERIA_MOD_ASSIGNMENTS}"
            ),
            Self::ModSourceUnknown { source_id } => write!(
                f,
                "sourceId {source_id} names no engine modulation source, past the ceiling of \
                 {BACTERIA_MOD_SOURCE_COUNT}"
            ),
            Self::ModTargetUnknown { target_param } => write!(
                f,
                "targetParam {target_param} names no engine modulation target, past the ceiling \
                 of {BACTERIA_MOD_TARGET_COUNT}"
            ),

            Self::ExternalPluginUnbound { device_id } => write!(
                f,
                "device '{device_id}' is an externally hosted plugin with no engine-owned \
                 instance to bind"
            ),
            Self::NoNativeRealisation {
                device_id,
                device_type,
            } => write!(
                f,
                "device '{device_id}' of type '{device_type}' has no native realisation"
            ),
            Self::NotInstrumentParameterName { device_id, key } => write!(
                f,
                "device '{device_id}' carries parameter '{key}', which is not an instrument \
                 parameter name: a name is 1 to {BUILTIN_PARAM_NAME_CAPACITY} bytes of ASCII \
                 letters, digits and underscores"
            ),
            Self::FractionalProofParameter { device_id, key } => write!(
                f,
                "device '{device_id}' refuses fractional Proof parameter '{key}'"
            ),
            Self::ProofParameterRefused { device_id, key } => write!(
                f,
                "device '{device_id}' refuses Proof parameter '{key}' or its value"
            ),
            Self::DuplicateProofModuleOrder { device_id } => write!(
                f,
                "device '{device_id}' carries a duplicate Proof module order"
            ),
            Self::NoProofParameter { device_id, key } => {
                write!(f, "device '{device_id}' has no Proof parameter '{key}'")
            }
            Self::NoTransientShaperParameter { device_id, key } => write!(
                f,
                "device '{device_id}' has no Transient Shaper parameter '{key}'"
            ),
            Self::NoStockEqParameter { device_id, key } => {
                write!(f, "device '{device_id}' has no stock EQ parameter '{key}'")
            }
            Self::NoStockFilterParameter { device_id, key } => {
                write!(f, "device '{device_id}' has no stock Filter parameter '{key}'")
            }
            Self::NoStockGainParameter { device_id, key } => {
                write!(f, "device '{device_id}' has no stock Gain parameter '{key}'")
            }
            Self::NoStockModulationParameter { device_id, key } => {
                write!(f, "device '{device_id}' has no modulation parameter '{key}'")
            }
            Self::NoStockScalarParameter { device_id, key } => {
                write!(f, "device '{device_id}' has no stock parameter '{key}'")
            }
            Self::KneadUnmapped { device_id, key } => write!(
                f,
                "device '{device_id}' carries parameter '{key}', which knead does not map"
            ),
            Self::HostedInstanceAlreadyInChain { instance_id } => {
                write!(f, "Hosted instance '{instance_id}' is already placed on a strip")
            }
            Self::HostedInstanceNotAttached {
                device_id,
                instance_id,
            } => write!(
                f,
                "device '{device_id}' names hosted plugin instance '{instance_id}', which is \
                 not attached to the engine"
            ),
            Self::DeviceAlreadyInChain { device_id } => {
                write!(f, "device id '{device_id}' is already in a chain")
            }
            Self::ModAssignmentsNotBacteria {
                device_id,
                device_type,
            } => write!(
                f,
                "device '{device_id}' of type '{device_type}' carries modAssignments, which \
                 only a bacteria device may set"
            ),
            Self::CrumbsNotAttached { device_id } => write!(
                f,
                "device '{device_id}' is a Crumbs sampler whose native instance is not \
                 attached to the engine"
            ),
            Self::TooManyModAssignments { device_id, rows } => write!(
                f,
                "device '{device_id}' names {rows} mod assignments, past the engine's ceiling \
                 of {MAX_BACTERIA_MOD_ASSIGNMENTS}"
            ),
            Self::LevainNoBank { device_id } => {
                write!(
                    f,
                    "device '{device_id}' of type levain names no sample bank"
                )
            }
            Self::LevainBankUnregistered {
                device_id,
                bank_key,
            } => write!(
                f,
                "device '{device_id}' names levain bank '{bank_key}', which is not registered"
            ),
            Self::ChainSlotBudget { device_id } => write!(
                f,
                "device '{device_id}': the project holds its maximum of \
                 {TIMELINE_CHAIN_SLOT_BUDGET} native devices"
            ),

            Self::GateWriteShapeUnsupported { gate } => write!(
                f,
                "write-parameter: gate-write-shape-unsupported — {gate} accepts only a step \
                 natively"
            ),
            Self::RampLandsBeforeStart => {
                f.write_str("write-parameter: ramp-to lands before it starts")
            }
            Self::SmoothedWriteUnsupported => f.write_str(
                "write-parameter: smoothed-write-unsupported — the native automation queue has \
                 no exponential-approach primitive (Web Audio setTargetAtTime); refused rather \
                 than landed as a different shape",
            ),

            Self::ClipOnBus { track_id } => write!(
                f,
                "schedule-clip: strip '{track_id}' is a bus; only a track plays clips"
            ),
            Self::ClipCapacity { track_id } => write!(
                f,
                "schedule-clip: track '{track_id}' holds its maximum of {MAX_TRACK_CLIPS} clips"
            ),
            Self::ClipRateNotPositive { rate } => write!(
                f,
                "schedule-clip: playbackRate {rate} refused — a clip rate must be positive"
            ),
            Self::ClipRateUnrenderable => {
                f.write_str("schedule-clip: the clip's effective rate is not renderable")
            }
            Self::ClipGainNegative => f.write_str("schedule-clip: clip gain is negative"),
            Self::FadeInBeforeStart => {
                f.write_str("schedule-clip: fadeIn reaches full before the clip starts")
            }
            Self::FadeOutAfterEnd => {
                f.write_str("schedule-clip: fadeOut begins after the clip ends")
            }
            Self::ClipWindowFrameInvalid { field, value } => write!(
                f,
                "schedule-clip: window {field} {value} refused — a window frame must be a whole, \
                 non-negative engine frame"
            ),
            Self::ClipWindowEmpty {
                from_frame,
                to_frame,
            } => write!(
                f,
                "schedule-clip: window [{from_frame}, {to_frame}) holds no frame"
            ),
            Self::ClipWindowPastParent {
                to_frame,
                parent_length,
            } => write!(
                f,
                "schedule-clip: window ends at frame {to_frame}, past its parent clip's \
                 {parent_length} frames"
            ),
            Self::ClipWindowSampleRate {
                window_rate,
                engine_rate,
            } => write!(
                f,
                "schedule-clip: window frames counted at {window_rate} Hz cannot be placed on an \
                 engine running at {engine_rate} Hz"
            ),
            Self::ClipWindowWithEnvelope => f.write_str(
                "schedule-clip: a windowed clip carries a gain envelope the native wire cannot play",
            ),

            Self::PcmNotWholeFrames { pcm_len, channels } => write!(
                f,
                "PCM byte length {pcm_len} is not a whole number of {channels}-channel f32 frames"
            ),
            Self::PcmEmpty => f.write_str(
                "PCM payload holds zero frames — a clip scheduled from it could only render \
                 silence, which the contract forbids for a real source",
            ),
            Self::PcmTooLong { frames } => write!(
                f,
                "PCM payload holds {frames} frames per channel, above the \
                 {MAX_OFFLINE_RENDER_FRAMES}-frame ceiling"
            ),

            Self::OfflineSampleRateOutOfRange { sample_rate } => write!(
                f,
                "Sample rate {sample_rate} Hz is outside the offline render's supported range of \
                 {} to {} Hz",
                OFFLINE_RENDER_SAMPLE_RATES.start(),
                OFFLINE_RENDER_SAMPLE_RATES.end()
            ),
            Self::OfflineFrameCountZero => f.write_str("Frame count must be at least 1"),
            Self::OfflineFrameCountTooLarge { frames } => write!(
                f,
                "Frame count {frames} exceeds the offline render ceiling of \
                 {MAX_OFFLINE_RENDER_FRAMES}"
            ),
            Self::OfflineHeadPastCeiling {
                frames,
                head_frames,
            } => write!(
                f,
                "{OFFLINE_RENDER_HEAD_PAST_CEILING}: frame count {frames} plus the \
                 {head_frames}-frame compensation head exceeds the offline render ceiling \
                 of {MAX_OFFLINE_RENDER_FRAMES}"
            ),
        }
    }
}
