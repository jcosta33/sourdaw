//! What this host puts on a VST3 plugin's audio buses, agreed once at
//! activation and replaced together on an I/O or component restart.
//!
//! VST3 makes the host responsible for the whole bus picture. `ProcessData`
//! must carry *every* bus the component declared — a plugin reads
//! `numInputs`/`numOutputs` and indexes into the arrays it was given, so a host
//! that passes one bus to a plugin with two reads past the end of the host's own
//! array. And the arrangement on the main pair is whatever the host last stated
//! through `setBusArrangements`; a host that never calls it leaves a
//! surround-capable plugin on the default it shipped, which is not the stereo
//! pair the engine's plugin slots carry.
//!
//! The layout is therefore read, negotiated and frozen here, before the first
//! block. Everything the audio thread needs is a plain channel count it can
//! index; nothing in this module runs on the audio thread.

use crate::traits::{
    AudioPort, AudioPortConnection, AudioPortIdentity, AudioPortLayoutUnavailable, AudioPortRole,
    AudioPortUnavailable, LegacyProgramme, ProgrammeBinding, Vst3LiveAudioPortId,
};
use crate::vst3_host::read_string128;
use vst3::ComPtr;
use vst3::Steinberg::Vst::{
    BusDirections_, BusInfo, BusInfo_::BusFlags_, BusTypes_, IAudioProcessor, IAudioProcessorTrait,
    IComponent, IComponentTrait, MediaTypes_, SpeakerArr, SpeakerArrangement, String128,
};
use vst3::Steinberg::{int32, kResultOk};

/// Channels the engine's plugin slots carry, and therefore the widest main bus
/// this host can feed or take.
pub const HOST_CHANNELS: usize = 2;

/// The most audio buses, per direction, this host will read from a plugin.
///
/// `getBusCount` is a plugin-supplied `int32`, so it is an untrusted loop bound
/// and an untrusted allocation size. Real plugins declare a handful; the bound
/// is the scanner's, for the same reason.
const MAX_AUDIO_BUSES: int32 = 64;
const MAX_AUDIO_BUS_CHANNELS: usize = SpeakerArrangement::BITS as usize;

/// One declared audio bus, in the terms a block needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BusGeometry {
    /// Channels the plugin accepted for this bus.
    pub channels: usize,
    /// Whether the host's own scratch is mapped onto this bus. At most one bus
    /// per direction is the main one; every other is declared and fed nothing.
    pub is_main: bool,
    /// Whether this bus must be treated as active by default: true whenever
    /// `getBusInfo` failed, `busType` is not `kAux` (including `kMain` before
    /// normalization and unknown bus types), or `kDefaultActive` is set in
    /// `BusInfo::flags`. Fails closed so an undescribed or non-`kAux` secondary
    /// bus cannot stay active without buffers.
    pub default_active: bool,
    /// Whether the plugin confirmed this bus's channel width via `getBusInfo`
    /// or `getBusArrangement`. When `false`, `channels == 0` represents an
    /// unknown width rather than a confirmed empty bus, so secondary
    /// deactivation still fails closed.
    pub channels_known: bool,
}

/// Every audio bus one activated instance runs with, in declaration order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BusLayout {
    pub inputs: Vec<BusGeometry>,
    pub outputs: Vec<BusGeometry>,
}

impl BusLayout {
    /// Channels the host writes into the main input bus, zero when the plugin
    /// declares no audio input at all — which is what an instrument does.
    pub fn main_input_channels(&self) -> usize {
        main_channels(&self.inputs)
    }

    /// Channels the host reads back from the main output bus.
    pub fn main_output_channels(&self) -> usize {
        main_channels(&self.outputs)
    }
}

fn main_channels(buses: &[BusGeometry]) -> usize {
    buses
        .iter()
        .find(|bus| bus.is_main)
        .map_or(0, |bus| bus.channels)
}

/// The arrangement this host states for a main bus of the given width.
///
/// Only mono and stereo have a spelling here because only those two are widths
/// the engine's slots can carry; anything else is a bus this host has no signal
/// for, and `kEmpty` says exactly that rather than naming a layout it cannot
/// fill.
pub fn host_arrangement(channels: usize) -> SpeakerArrangement {
    match channels {
        1 => SpeakerArr::kMono,
        2 => SpeakerArr::kStereo,
        _ => SpeakerArr::kEmpty,
    }
}

/// How many channels an arrangement carries. VST3 arrangements are a speaker
/// bitmask, so the channel count is the number of speakers set.
pub fn arrangement_channels(arrangement: SpeakerArrangement) -> usize {
    arrangement.count_ones() as usize
}

/// The main-bus widths to offer a plugin, most preferred first.
///
/// The plugin's own declaration comes first — clamped to what the host can
/// carry, which is the whole point of negotiating with a surround-capable
/// plugin — and the other width this host can feed comes second, so a plugin
/// that will only run mono still gets an offer it can accept.
pub fn main_bus_candidates(declared_channels: usize) -> Vec<usize> {
    if declared_channels == 0 {
        return Vec::new();
    }
    let preferred = declared_channels.clamp(1, HOST_CHANNELS);
    let alternative = if preferred == 1 { HOST_CHANNELS } else { 1 };
    vec![preferred, alternative]
}

/// One silence bit per declared channel of a bus that has no signal.
pub fn silent_channel_flags(channels: usize) -> u64 {
    if channels >= u64::BITS as usize {
        return u64::MAX;
    }
    (1u64 << channels) - 1
}

pub use crate::traits::AudioPortDirection as BusDirection;

impl BusDirection {
    const fn label(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::Output => "output",
        }
    }

    const fn vst3_code(self) -> int32 {
        match self {
            Self::Input => BusDirections_::kInput as int32,
            Self::Output => BusDirections_::kOutput as int32,
        }
    }
}

/// Why no bus layout the host can feed was agreed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BusLayoutError {
    /// A main bus still runs more channels than the host carries after every
    /// offer.
    UnfeedableMainBus {
        name: String,
        direction: BusDirection,
        channels: usize,
    },
    /// The component reported a row count outside the host's supported range.
    InvalidAudioBusCount {
        name: String,
        direction: BusDirection,
        count: int32,
    },
    /// The component reported a different number of audio buses after the host
    /// stated its arrangement. The frozen row table still has the declared
    /// length, so a block would carry fewer buffers than the component expects
    /// or activation would address rows the component no longer has.
    ChangedAudioBusCount {
        name: String,
        direction: BusDirection,
        declared: int32,
        settled: int32,
    },
    /// Neither metadata API supplied a usable channel count for this row.
    UnknownAudioBusWidth {
        name: String,
        direction: BusDirection,
        bus_index: usize,
    },
    /// A bus width that cannot fit a VST3 speaker arrangement or silence mask.
    UnrepresentableAudioBusWidth {
        name: String,
        direction: BusDirection,
        bus_index: usize,
        channels: usize,
    },
    /// A secondary audio bus that starts active by default refused
    /// deactivation, so leaving it unmapped would risk a null-buffer access on
    /// the audio thread.
    UnstoppableSecondaryBus {
        name: String,
        direction: BusDirection,
        bus_index: usize,
        channels: usize,
    },
}

impl std::fmt::Display for BusLayoutError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnfeedableMainBus {
                name,
                direction,
                channels,
            } => write!(
                f,
                "[VST3] '{name}' refused every main audio bus arrangement this host can feed: \
                 its main {} bus runs {channels} channels, and the host carries mono or stereo",
                direction.label()
            ),
            Self::InvalidAudioBusCount {
                name,
                direction,
                count,
            } => write!(
                f,
                "[VST3] '{name}' reported {count} {} audio buses; the host supports 0 to {MAX_AUDIO_BUSES}",
                direction.label()
            ),
            Self::ChangedAudioBusCount {
                name,
                direction,
                declared,
                settled,
            } => write!(
                f,
                "[VST3] '{name}' changed its {} audio bus count from {declared} to {settled} \
                 after the host negotiated the bus layout",
                direction.label()
            ),
            Self::UnknownAudioBusWidth {
                name,
                direction,
                bus_index,
            } => write!(
                f,
                "[VST3] '{name}' did not report a channel count for {} audio bus #{bus_index}",
                direction.label()
            ),
            Self::UnrepresentableAudioBusWidth {
                name,
                direction,
                bus_index,
                channels,
            } => write!(
                f,
                "[VST3] '{name}' reported {channels} channels for {} audio bus #{bus_index}; a VST3 arrangement supports up to {MAX_AUDIO_BUS_CHANNELS}",
                direction.label()
            ),
            Self::UnstoppableSecondaryBus {
                name,
                direction,
                bus_index,
                channels,
            } => write!(
                f,
                "[VST3] '{name}' refused to deactivate secondary {} audio bus \
                 #{bus_index} ({channels} channels); this host only feeds one main bus per direction",
                direction.label()
            ),
        }
    }
}

impl std::error::Error for BusLayoutError {}

pub(crate) struct NegotiatedBusLayout {
    pub geometry: BusLayout,
    pub ports: Result<Vec<AudioPort>, AudioPortLayoutUnavailable>,
    pub input_programme: Option<ProgrammeBinding>,
    pub output_programme: Option<ProgrammeBinding>,
}

#[derive(PartialEq, Eq)]
struct BusDescription {
    name: String128,
    media: int32,
    direction: int32,
    bus_type: int32,
    control_voltage: bool,
}

impl BusDescription {
    fn role(&self) -> Option<AudioPortRole> {
        match self.bus_type {
            kind if kind == BusTypes_::kMain as int32 => Some(AudioPortRole::Main),
            kind if kind == BusTypes_::kAux as int32 => Some(AudioPortRole::Auxiliary),
            _ => None,
        }
    }
}

impl From<&BusInfo> for BusDescription {
    fn from(info: &BusInfo) -> Self {
        let mut name = info.name;
        if let Some(end) = name.iter().position(|unit| *unit == 0) {
            name[end..].fill(0);
        }
        let cv_flag = u32::from_ne_bytes(BusFlags_::kIsControlVoltage.to_ne_bytes());
        Self {
            name,
            media: info.mediaType,
            direction: info.direction,
            bus_type: info.busType,
            control_voltage: (info.flags & cv_flag) != 0,
        }
    }
}

/// One declared audio row. The collected identity drives activation, while
/// its fallback width is refreshed after negotiation for processing.
struct DeclaredBus {
    description: Option<BusDescription>,
    channels: usize,
    channels_known: bool,
    is_main: bool,
    default_active: bool,
    arrangement: SpeakerArrangement,
}

/// Record every `default_active` bus in `buses` into `active_mask`.
///
/// Called before any early refusal can abort negotiation or activation so the
/// conservative bitmask remembers every default-active bus until a subsequent
/// `activateBus(..., 0)` explicitly returns `kResultOk`. A changed bus count
/// cannot describe its settled rows, so that refusal seeds every one of them
/// instead.
fn seed_default_active_buses(buses: &[BusGeometry], active_mask: &mut u64) {
    for (index, bus) in buses.iter().enumerate() {
        if bus.default_active && index < u64::BITS as usize {
            *active_mask |= 1u64 << index;
        }
    }
}

/// Record every row in `0..count` as possibly active in `active_mask`.
///
/// A changed bus count aborts negotiation before the settled rows can be
/// described, so any of those rows may already be active in the component.
/// Recording every one keeps a later restart from treating a row as inactive
/// until an explicit `activateBus(..., 0)` returns `kResultOk`.
fn seed_possibly_active_buses(active_mask: &mut u64, count: int32) {
    let rows = usize::try_from(count).unwrap_or(0).min(u64::BITS as usize);
    *active_mask |= if rows == u64::BITS as usize {
        u64::MAX
    } else {
        (1u64 << rows) - 1
    };
}

/// Record every row in both directions as possibly active.
///
/// A bus count outside the host's supported range leaves the component's
/// actual rows unknown, so any of them may still be active. Recording all bits
/// keeps a later restart from treating an active row as inactive until an
/// explicit `activateBus(..., 0)` returns `kResultOk`.
fn seed_all_possibly_active(active_inputs: &mut u64, active_outputs: &mut u64) {
    *active_inputs = u64::MAX;
    *active_outputs = u64::MAX;
}

/// Read the plugin's audio bus declaration, agree an arrangement the host can
/// actually feed, and freeze the result.
///
/// Seeds `active_inputs` and `active_outputs` with every `default_active` bus
/// before `refuse_unfeedable_main_bus` can return an error, every settled row
/// before `ChangedAudioBusCount` can, and every bit before any
/// `InvalidAudioBusCount` read can, so later restart passes never lose track
/// of a bus that may still be active.
///
/// # Safety
/// `component` must be initialised and inactive, and `processor` must be its
/// own audio processor: `setBusArrangements` is defined only in that state.
pub(crate) unsafe fn negotiate_bus_layout(
    component: &ComPtr<IComponent>,
    processor: &ComPtr<IAudioProcessor>,
    active_inputs: &mut u64,
    active_outputs: &mut u64,
    name: &str,
) -> Result<NegotiatedBusLayout, BusLayoutError> {
    let read_count = |direction, active_inputs: &mut u64, active_outputs: &mut u64| {
        // SAFETY: this function's contract makes the component initialised.
        match unsafe { checked_audio_bus_count(component, direction) } {
            Ok(count) => Ok(count),
            Err(count) => {
                seed_all_possibly_active(active_inputs, active_outputs);
                Err(BusLayoutError::InvalidAudioBusCount {
                    name: name.to_string(),
                    direction,
                    count,
                })
            }
        }
    };
    let input_count = read_count(BusDirection::Input, active_inputs, active_outputs)?;
    let output_count = read_count(BusDirection::Output, active_inputs, active_outputs)?;
    // SAFETY: these counts just came from the initialised component.
    let mut inputs = unsafe { declared_buses(component, BusDirection::Input, input_count) };
    // SAFETY: likewise for the output count.
    let mut outputs = unsafe { declared_buses(component, BusDirection::Output, output_count) };

    // SAFETY: this fn's contract makes `processor` the audio processor of an
    // initialised, inactive component, the state `setBusArrangements` needs.
    unsafe { negotiate_main_pair(processor, &inputs, &outputs) };

    let settled_input_count = read_count(BusDirection::Input, active_inputs, active_outputs)?;
    let settled_output_count = read_count(BusDirection::Output, active_inputs, active_outputs)?;

    // The rows and the process tables keep the declared count: a later count
    // change would leave them shorter than the component's own buses, and
    // activation would index rows the component no longer has.
    let changed = if settled_input_count != input_count {
        Some((BusDirection::Input, input_count, settled_input_count))
    } else if settled_output_count != output_count {
        Some((BusDirection::Output, output_count, settled_output_count))
    } else {
        None
    };
    if let Some((direction, declared, settled)) = changed {
        // The settled rows cannot be described after a count change, so mark
        // every row the component just reported as possibly active; a later
        // restart can clear one only when `activateBus(..., 0)` confirms it.
        seed_possibly_active_buses(active_inputs, settled_input_count);
        seed_possibly_active_buses(active_outputs, settled_output_count);
        return Err(BusLayoutError::ChangedAudioBusCount {
            name: name.to_string(),
            direction,
            declared,
            settled,
        });
    }

    // SAFETY: the component is still initialised and inactive, and both
    // settled counts were just read from it.
    let inputs_match = unsafe {
        settle_bus_info(
            component,
            BusDirection::Input,
            &mut inputs,
            settled_input_count,
        )
    };
    // SAFETY: likewise for the output count.
    let outputs_match = unsafe {
        settle_bus_info(
            component,
            BusDirection::Output,
            &mut outputs,
            settled_output_count,
        )
    };
    // SAFETY: the processor is initialised and the settled count belongs to
    // its component.
    let (input_geometry, mut input_ports) =
        unsafe { accepted_geometry(processor, &inputs, BusDirection::Input, settled_input_count) };
    // SAFETY: likewise for the output count.
    let (output_geometry, mut output_ports) = unsafe {
        accepted_geometry(
            processor,
            &outputs,
            BusDirection::Output,
            settled_output_count,
        )
    };
    let geometry = BusLayout {
        inputs: input_geometry,
        outputs: output_geometry,
    };

    seed_default_active_buses(&geometry.inputs, active_inputs);
    seed_default_active_buses(&geometry.outputs, active_outputs);
    refuse_unfeedable_main_bus(&geometry, name)?;
    let input_row = permitted_programme_row(&geometry.inputs);
    let output_row = permitted_programme_row(&geometry.outputs);
    let legacy_programme = LegacyProgramme {
        input_channels: input_row.map_or(0, |(_, channels)| channels),
        output_channels: output_row.map_or(0, |(_, channels)| channels),
    };
    let layout = if inputs_match && outputs_match {
        Ok(())
    } else {
        Err(AudioPortLayoutUnavailable::ChangedDuringNegotiation { legacy_programme })
    };
    let (input_programme, output_programme, ports) = match layout {
        Ok(()) => {
            let input = input_row
                .and_then(|row| ProgrammeBinding::bind(row, BusDirection::Input, &mut input_ports));
            let output = output_row.and_then(|row| {
                ProgrammeBinding::bind(row, BusDirection::Output, &mut output_ports)
            });
            input_ports.extend(output_ports);
            (input, output, Ok(input_ports))
        }
        Err(reason) => (
            input_row.map(ProgrammeBinding::legacy),
            output_row.map(ProgrammeBinding::legacy),
            Err(reason),
        ),
    };
    Ok(NegotiatedBusLayout {
        geometry,
        ports,
        input_programme,
        output_programme,
    })
}

/// The first normalized main row is the only row the host can activate and map.
pub(crate) fn permitted_programme_row(buses: &[BusGeometry]) -> Option<(usize, usize)> {
    let (row, bus) = buses.iter().enumerate().find(|(_, bus)| bus.is_main)?;
    (1..=HOST_CHANNELS)
        .contains(&bus.channels)
        .then_some((row, bus.channels))
}

/// Apply the frozen bus layout's active state for one audio direction: activate
/// the single main bus and explicitly deactivate every non-main bus.
///
/// VST3 marks `kMain` and `kDefaultActive` buses active by default, and
/// `setActive(0)` does not reset per-bus activation state from earlier
/// `activateBus(..., 1)` calls. Leaving any default-active or previously
/// host-activated secondary bus active would let the plugin dereference one
/// of its null channel pointers (on outputs `silenceFlags` is plugin-written),
/// so a non-`kResultOk` deactivation
/// on such a bus whose width is non-zero or unknown refuses activation.
/// Non-`kResultOk` answers on the main bus or on already-inactive `kAux` buses
/// remain tolerated so plugins whose `activateBus` returns `kNotImplemented`
/// keep working. `previously_active` is seeded with every `default_active` bus
/// up front and cleared only on a confirmed `kResultOk` deactivation, so
/// mid-pass errors, confirmed-empty buses that later widen, and `kIoChanged` /
/// `kReloadComponent` restarts never lose track of a still-active bus.
/// Driving `activateBus` from the frozen `buses` slice rather than re-querying
/// the component also eliminates any TOCTOU mismatch if a plugin mutates its
/// bus info after `setBusArrangements`.
///
/// # Safety
/// `component` must be initialised and inactive, and `buses` must match the
/// audio buses negotiated for `direction` on `component`. When present,
/// `programme` must be the admitted main row within those buses.
pub(crate) unsafe fn activate_audio_buses(
    component: &ComPtr<IComponent>,
    direction: BusDirection,
    buses: &[BusGeometry],
    programme: Option<ProgrammeBinding>,
    previously_active: &mut u64,
    name: &str,
) -> Result<(), BusLayoutError> {
    seed_default_active_buses(buses, previously_active);

    for (index, bus) in buses.iter().enumerate() {
        let bit = (index < u64::BITS as usize).then(|| 1u64 << index);
        let was_previously_active = bit.is_some_and(|mask| (*previously_active & mask) != 0);
        let activate = programme.is_some_and(|binding| binding.row == index);
        if activate {
            if let Some(mask) = bit {
                *previously_active |= mask;
            }
        }
        // SAFETY: `component` is a live COM pointer held by the `ComPtr`, and is
        // initialised and inactive by this fn's contract, as `activateBus`
        // requires; `index` is within the frozen layout negotiated from this
        // component.
        let result = unsafe {
            component.activateBus(
                MediaTypes_::kAudio as int32,
                direction.vst3_code(),
                index as int32,
                u8::from(activate),
            )
        };
        if !activate {
            if result == kResultOk {
                if let Some(mask) = bit {
                    *previously_active &= !mask;
                }
            } else if (bus.default_active || was_previously_active)
                && (bus.channels > 0 || !bus.channels_known)
            {
                return Err(BusLayoutError::UnstoppableSecondaryBus {
                    name: name.to_string(),
                    direction,
                    bus_index: index,
                    channels: bus.channels,
                });
            }
        }
    }
    Ok(())
}

/// Refuse invalid counts before walking or allocating any bus arrays.
///
/// # Safety
/// The component must be initialised.
unsafe fn checked_audio_bus_count(
    component: &ComPtr<IComponent>,
    direction: BusDirection,
) -> Result<int32, int32> {
    // SAFETY: the component is initialised by this function's contract.
    let count =
        unsafe { component.getBusCount(MediaTypes_::kAudio as int32, direction.vst3_code()) };
    if !(0..=MAX_AUDIO_BUSES).contains(&count) {
        return Err(count);
    }
    Ok(count)
}

/// Read every audio bus the component declares in one direction.
///
/// # Safety
/// The component must be initialised and `count` must have been read from it.
unsafe fn declared_buses(
    component: &ComPtr<IComponent>,
    direction: BusDirection,
    count: int32,
) -> Vec<DeclaredBus> {
    let direction = direction.vst3_code();
    let mut buses: Vec<DeclaredBus> = (0..count)
        .map(|index| {
            // SAFETY: live initialised component and `index < count` from that component.
            let info = unsafe { read_bus_info(component, direction, index) };
            // SAFETY: `component` is initialised by this fn's contract.
            let reported = unsafe { processor_arrangement_of(component, direction, index) };
            let described_channels = info
                .as_ref()
                .and_then(|info| usize::try_from(info.channelCount).ok());
            let (channels, channels_known) = match (described_channels, reported) {
                (Some(count), _) => (count, true),
                (None, Some(arrangement)) => (arrangement_channels(arrangement), true),
                (None, None) => (0, false),
            };
            // The flag constant is `c_int` on Windows and `c_uint` elsewhere,
            // while `BusInfo::flags` is always `u32`.
            let default_active_flag = u32::from_ne_bytes(BusFlags_::kDefaultActive.to_ne_bytes());
            let is_main = info
                .as_ref()
                .is_some_and(|info| info.busType == BusTypes_::kMain as int32);
            let default_active = info.as_ref().is_none_or(|info| {
                info.busType != BusTypes_::kAux as int32 || (info.flags & default_active_flag) != 0
            });
            DeclaredBus {
                description: info.as_ref().map(BusDescription::from),
                channels,
                channels_known,
                is_main,
                default_active,
                arrangement: declared_arrangement(reported, channels),
            }
        })
        .collect();

    normalize_main_bus(&mut buses);
    buses
}

/// Read one descriptor without changing the processing layout.
///
/// # Safety
/// The component must be initialised and the index within its reported count.
unsafe fn read_bus_info(
    component: &ComPtr<IComponent>,
    direction: int32,
    index: int32,
) -> Option<BusInfo> {
    // SAFETY: `BusInfo` is a C struct of integers and a fixed UTF-16 array.
    let mut info: BusInfo = unsafe { std::mem::zeroed() };
    // SAFETY: the caller supplies an initialised component and a reported
    // index; `info` is writable for the duration of the call.
    (unsafe { component.getBusInfo(MediaTypes_::kAudio as int32, direction, index, &mut info) }
        == kResultOk)
        .then_some(info)
}

/// Read back the settled rows and widths without proposing new arrangements.
///
/// # Safety
/// Both interfaces must belong to the same initialised instance, accessed
/// exclusively on the host UI thread.
pub(crate) unsafe fn readback_matches(
    component: &ComPtr<IComponent>,
    processor: &ComPtr<IAudioProcessor>,
    layout: &BusLayout,
    ports: &[AudioPort],
) -> bool {
    let mut offset = 0;
    for (direction, expected) in [
        (BusDirection::Input, &layout.inputs),
        (BusDirection::Output, &layout.outputs),
    ] {
        // SAFETY: the component and processor are initialised and exclusive.
        let Ok(count) = (unsafe { checked_audio_bus_count(component, direction) }) else {
            return false;
        };
        if count as usize != expected.len() {
            return false;
        }
        // SAFETY: the count just came from the initialised component.
        let declared = unsafe { declared_buses(component, direction, count) };
        // SAFETY: the declarations just came from this processor's component.
        let (geometry, readback) =
            unsafe { accepted_geometry(processor, &declared, direction, count) };
        let expected_ports = &ports[offset..offset + expected.len()];
        if geometry != *expected
            || readback.iter().zip(expected_ports).any(|(now, old)| {
                now.name != old.name
                    || now.role != old.role
                    || now.channels != old.channels
                    || now.availability.as_ref().err() != old.availability.as_ref().err()
            })
        {
            return false;
        }
        offset += expected.len();
    }
    true
}

/// Refresh each frozen row's fallback width and check whether the port
/// descriptions still match. A plug-in can adapt its widths even when
/// `setBusArrangements` returns false. Only the settled channel count can
/// stand in for unavailable arrangement readback.
///
/// # Safety
/// The component must be initialised and `count` must have been read from it.
unsafe fn settle_bus_info(
    component: &ComPtr<IComponent>,
    direction: BusDirection,
    declared: &mut [DeclaredBus],
    count: int32,
) -> bool {
    let mut descriptions_match = count as usize == declared.len();
    for (index, bus) in declared.iter_mut().enumerate() {
        let info = if index < count as usize {
            // SAFETY: the initialised component still declares this row.
            unsafe { read_bus_info(component, direction.vst3_code(), index as int32) }
        } else {
            None
        };
        descriptions_match &= bus.description == info.as_ref().map(BusDescription::from);
        let channels = info.and_then(|info| usize::try_from(info.channelCount).ok());
        bus.channels = channels.unwrap_or(0);
        bus.channels_known = channels.is_some();
    }
    descriptions_match
}

/// Enforce the single-main-bus invariant on one direction's declared buses.
///
/// The first bus the plugin marked `kMain` is the main bus. VST3 names bus zero
/// the main bus by convention, so a plugin that labels none of its buses
/// `kMain` falls back to bus zero rather than running with no main bus at all.
/// Any subsequent `kMain` bus is demoted so at most one bus per direction ever
/// participates in main-pair negotiation or claims the host's scratch.
fn normalize_main_bus(buses: &mut [DeclaredBus]) {
    let main_index = buses.iter().position(|bus| bus.is_main).unwrap_or(0);
    for (index, bus) in buses.iter_mut().enumerate() {
        bus.is_main = index == main_index;
    }
}

/// The arrangement the plugin already has on a bus, when it will say.
///
/// # Safety
/// `component` must be initialised.
unsafe fn processor_arrangement_of(
    component: &ComPtr<IComponent>,
    direction: int32,
    index: int32,
) -> Option<SpeakerArrangement> {
    let processor = component.cast::<IAudioProcessor>()?;
    let mut arrangement: SpeakerArrangement = SpeakerArr::kEmpty;
    // SAFETY: `processor` is a live reference from `queryInterface` on an
    // initialised component (this fn's contract); `arrangement` is a local the
    // plugin writes for the call's duration only.
    (unsafe { processor.getBusArrangement(direction, index, &mut arrangement) } == kResultOk)
        .then_some(arrangement)
}

/// The arrangement to state for a bus the host is not changing.
///
/// `getBusArrangement` is the plugin's own answer and is preferred. A plugin
/// that will not answer it leaves only the channel count, and a bitmask of that
/// many speakers carries the same count — which is the only property this host
/// reads back out of an arrangement.
fn declared_arrangement(
    reported: Option<SpeakerArrangement>,
    channels: usize,
) -> SpeakerArrangement {
    match reported {
        Some(arrangement) if arrangement_channels(arrangement) == channels => arrangement,
        _ => silent_channel_flags(channels),
    }
}

/// State the host's main-bus widths, trying each candidate until the plugin
/// accepts one.
///
/// Non-main buses are stated at the arrangement the plugin already declared:
/// this host feeds them nothing, and asking a plugin to drop a sidechain it
/// declared is a change it has every right to refuse — which would lose the
/// main pair along with it.
///
/// # Safety
/// `processor` must be the audio processor of an initialised, inactive
/// component, the only state in which `setBusArrangements` is defined.
unsafe fn negotiate_main_pair(
    processor: &ComPtr<IAudioProcessor>,
    inputs: &[DeclaredBus],
    outputs: &[DeclaredBus],
) {
    let input_widths = main_bus_candidates(main_declared_channels(inputs));
    let output_widths = main_bus_candidates(main_declared_channels(outputs));
    let attempts = input_widths.len().max(output_widths.len()).max(1);

    for attempt in 0..attempts {
        let mut requested_inputs =
            requested_arrangements(inputs, input_widths.get(attempt).copied());
        let mut requested_outputs =
            requested_arrangements(outputs, output_widths.get(attempt).copied());

        // SAFETY: the processor is initialised and inactive by this fn's
        // contract; both pointers come from live local `Vec`s whose lengths are
        // passed beside them, and the plugin only reads them during the call.
        let accepted = unsafe {
            processor.setBusArrangements(
                requested_inputs.as_mut_ptr(),
                requested_inputs.len() as int32,
                requested_outputs.as_mut_ptr(),
                requested_outputs.len() as int32,
            )
        };
        if accepted == kResultOk {
            return;
        }
    }
}

fn main_declared_channels(buses: &[DeclaredBus]) -> usize {
    buses
        .iter()
        .find(|bus| bus.is_main)
        .map_or(0, |bus| bus.channels)
}

fn requested_arrangements(
    buses: &[DeclaredBus],
    main_width: Option<usize>,
) -> Vec<SpeakerArrangement> {
    let mut seen_main = false;
    buses
        .iter()
        .map(|bus| {
            if bus.is_main && !seen_main {
                seen_main = true;
                if let Some(width) = main_width {
                    return host_arrangement(width);
                }
            }
            bus.arrangement
        })
        .collect()
}

/// Read back what the plugin actually runs with, which is the only answer a
/// block may be built from — a `setBusArrangements` that returned success is
/// still allowed to have agreed to something narrower.
///
/// # Safety
/// `processor` must be the audio processor of an initialised component, and
/// `count` must be the component's settled row count.
unsafe fn accepted_geometry(
    processor: &ComPtr<IAudioProcessor>,
    declared: &[DeclaredBus],
    direction: BusDirection,
    count: int32,
) -> (Vec<BusGeometry>, Vec<AudioPort>) {
    build_accepted_geometry(declared, direction, |index| {
        if index >= count as usize {
            return None;
        }
        let mut arrangement: SpeakerArrangement = SpeakerArr::kEmpty;
        // SAFETY: initialised processor by this fn's contract; `arrangement`
        // is a local the plugin writes for the call's duration only.
        (unsafe {
            processor.getBusArrangement(direction.vst3_code(), index as int32, &mut arrangement)
        } == kResultOk)
            .then_some(arrangement)
    })
}

fn build_accepted_geometry(
    declared: &[DeclaredBus],
    direction: BusDirection,
    mut reported_arrangement: impl FnMut(usize) -> Option<SpeakerArrangement>,
) -> (Vec<BusGeometry>, Vec<AudioPort>) {
    let mut seen_main = false;
    declared
        .iter()
        .enumerate()
        .map(|(index, bus)| {
            let is_main = bus.is_main && !seen_main;
            if is_main {
                seen_main = true;
            }
            let accepted_channels = reported_arrangement(index).map(arrangement_channels);
            let geometry = BusGeometry {
                channels: accepted_channels.unwrap_or(bus.channels),
                is_main,
                default_active: bus.default_active,
                channels_known: bus.channels_known || accepted_channels.is_some(),
            };
            // The DSP fallback keeps existing plugins running when readback is
            // missing. It cannot attest that the negotiated width was accepted.
            let port = describe_audio_port(direction, bus.description.as_ref(), accepted_channels);
            (geometry, port)
        })
        .unzip()
}

fn describe_audio_port(
    direction: BusDirection,
    description: Option<&BusDescription>,
    channels: Option<usize>,
) -> AudioPort {
    let role = description.and_then(BusDescription::role);
    let availability = match (description, channels) {
        (None, _) | (_, None) => Err(AudioPortUnavailable::UnreadableMetadata),
        (Some(info), Some(1 | 2))
            if info.media == MediaTypes_::kAudio as int32
                && info.direction == direction.vst3_code()
                && role.is_some()
                && !info.control_voltage =>
        {
            Ok(AudioPortIdentity::Vst3Live(Vst3LiveAudioPortId::new()))
        }
        _ => Err(AudioPortUnavailable::UnsupportedLayout),
    };
    AudioPort {
        direction,
        name: description.map(|info| read_string128(&info.name)),
        role,
        channels,
        availability,
        connection: AudioPortConnection::Disconnected,
    }
}

/// Validate widths after deactivation so the unsafe-deactivation error keeps
/// precedence for an unknown bus the component might still try to process.
pub(crate) fn validate_process_bus_widths(
    layout: &BusLayout,
    name: &str,
) -> Result<(), BusLayoutError> {
    for (direction, buses) in [
        (BusDirection::Input, &layout.inputs),
        (BusDirection::Output, &layout.outputs),
    ] {
        for (bus_index, bus) in buses.iter().enumerate() {
            if !bus.channels_known {
                return Err(BusLayoutError::UnknownAudioBusWidth {
                    name: name.to_string(),
                    direction,
                    bus_index,
                });
            }
            if bus.channels > MAX_AUDIO_BUS_CHANNELS {
                return Err(BusLayoutError::UnrepresentableAudioBusWidth {
                    name: name.to_string(),
                    direction,
                    bus_index,
                    channels: bus.channels,
                });
            }
        }
    }
    Ok(())
}

fn refuse_unfeedable_main_bus(layout: &BusLayout, name: &str) -> Result<(), BusLayoutError> {
    for (direction, channels) in [
        (BusDirection::Input, layout.main_input_channels()),
        (BusDirection::Output, layout.main_output_channels()),
    ] {
        if channels <= HOST_CHANNELS {
            continue;
        }
        return Err(BusLayoutError::UnfeedableMainBus {
            name: name.to_string(),
            direction,
            channels,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The widths the host offers, in order. A plugin that declares more
    /// channels than the host carries is offered stereo first — the whole
    /// reason the host states an arrangement at all — and mono second.
    #[test]
    fn a_surround_plugin_is_offered_stereo_before_mono() {
        assert_eq!(main_bus_candidates(6), vec![2, 1]);
    }

    #[test]
    fn a_mono_plugin_is_offered_its_own_width_first() {
        assert_eq!(main_bus_candidates(1), vec![1, 2]);
    }

    /// A direction with no declared bus is offered nothing rather than an
    /// arrangement for a bus that does not exist.
    #[test]
    fn a_direction_with_no_bus_is_offered_no_arrangement() {
        assert!(main_bus_candidates(0).is_empty());
    }

    /// A VST3 arrangement is a speaker bitmask, and the channel count is the
    /// count of speakers in it — not the numeric value, which for mono is a
    /// single bit nineteen places up.
    #[test]
    fn an_arrangement_reports_the_channels_its_speakers_carry() {
        assert_eq!(arrangement_channels(SpeakerArr::kMono), 1);
        assert_eq!(arrangement_channels(SpeakerArr::kStereo), 2);
        assert_eq!(arrangement_channels(SpeakerArr::kEmpty), 0);
        assert_eq!(host_arrangement(1), SpeakerArr::kMono);
        assert_eq!(host_arrangement(2), SpeakerArr::kStereo);
        assert_eq!(host_arrangement(6), SpeakerArr::kEmpty);
    }

    /// A bus handed no buffers must be flagged silent on every channel, or the
    /// plugin is entitled to read the null pointer it was given.
    #[test]
    fn every_channel_of_an_unfed_bus_is_flagged_silent() {
        assert_eq!(silent_channel_flags(0), 0);
        assert_eq!(silent_channel_flags(1), 0b1);
        assert_eq!(silent_channel_flags(2), 0b11);
        assert_eq!(silent_channel_flags(64), u64::MAX);
        assert_eq!(silent_channel_flags(200), u64::MAX);
    }

    fn layout(input_channels: usize, output_channels: usize) -> BusLayout {
        BusLayout {
            inputs: vec![BusGeometry {
                channels: input_channels,
                is_main: true,
                default_active: true,
                channels_known: true,
            }],
            outputs: vec![BusGeometry {
                channels: output_channels,
                is_main: true,
                default_active: true,
                channels_known: true,
            }],
        }
    }

    /// A plugin still on a wider main bus after every offer has nowhere for the
    /// host's two channels to go, and passing it two pointers while claiming six
    /// channels is how a plugin reads memory the host never allocated.
    #[test]
    fn a_main_bus_wider_than_the_host_carries_is_refused_by_name() {
        let error = refuse_unfeedable_main_bus(&layout(2, 6), "Wide Reverb")
            .expect_err("six output channels cannot be fed");

        assert_eq!(
            error,
            BusLayoutError::UnfeedableMainBus {
                name: "Wide Reverb".to_string(),
                direction: BusDirection::Output,
                channels: 6,
            }
        );
        assert_eq!(
            error.to_string(),
            "[VST3] 'Wide Reverb' refused every main audio bus arrangement this host can feed: \
             its main output bus runs 6 channels, and the host carries mono or stereo"
        );
    }

    #[test]
    fn mono_and_stereo_main_buses_are_accepted_and_a_missing_one_is_not_an_error() {
        assert!(refuse_unfeedable_main_bus(&layout(2, 2), "Stereo").is_ok());
        assert!(refuse_unfeedable_main_bus(&layout(1, 1), "Mono").is_ok());
        assert!(
            refuse_unfeedable_main_bus(&layout(0, 2), "Instrument").is_ok(),
            "an instrument declares no audio input bus"
        );
    }

    /// The bus the host feeds is the one the plugin marked main, and its width
    /// is what a block maps the host's scratch onto.
    #[test]
    fn the_main_bus_width_is_read_from_the_bus_the_plugin_marked_main() {
        let with_sidechain = BusLayout {
            inputs: vec![
                BusGeometry {
                    channels: 2,
                    is_main: true,
                    default_active: true,
                    channels_known: true,
                },
                BusGeometry {
                    channels: 1,
                    is_main: false,
                    default_active: false,
                    channels_known: true,
                },
            ],
            outputs: Vec::new(),
        };

        assert_eq!(with_sidechain.main_input_channels(), 2);
        assert_eq!(
            with_sidechain.main_output_channels(),
            0,
            "a direction with no bus has no main width"
        );
    }

    fn declared(channels: usize, is_main: bool, arrangement: SpeakerArrangement) -> DeclaredBus {
        DeclaredBus {
            description: None,
            channels,
            channels_known: true,
            is_main,
            default_active: is_main,
            arrangement,
        }
    }

    /// Only the first `kMain` bus per direction may stay main; any further
    /// `kMain` bus is demoted so arrangement negotiation and scratch mapping
    /// never treat two buses as main.
    #[test]
    fn normalize_main_bus_keeps_only_the_first_main_bus_and_falls_back_to_bus_zero() {
        let mut multi_main = vec![
            declared(2, true, SpeakerArr::kStereo),
            declared(6, true, silent_channel_flags(6)),
            declared(2, true, SpeakerArr::kStereo),
        ];
        normalize_main_bus(&mut multi_main);
        assert_eq!(
            multi_main.iter().map(|bus| bus.is_main).collect::<Vec<_>>(),
            vec![true, false, false]
        );

        let mut aux_then_multi_main = vec![
            declared(1, false, SpeakerArr::kMono),
            declared(2, true, SpeakerArr::kStereo),
            declared(2, true, SpeakerArr::kStereo),
        ];
        normalize_main_bus(&mut aux_then_multi_main);
        assert_eq!(
            aux_then_multi_main
                .iter()
                .map(|bus| bus.is_main)
                .collect::<Vec<_>>(),
            vec![false, true, false]
        );

        let mut no_main = vec![
            declared(2, false, SpeakerArr::kStereo),
            declared(1, false, SpeakerArr::kMono),
        ];
        normalize_main_bus(&mut no_main);
        assert_eq!(
            no_main.iter().map(|bus| bus.is_main).collect::<Vec<_>>(),
            vec![true, false]
        );

        let mut empty: Vec<DeclaredBus> = Vec::new();
        normalize_main_bus(&mut empty);
        assert!(empty.is_empty());
    }

    /// Even if unnormalized declarations reach `requested_arrangements` or
    /// `build_accepted_geometry`, only the first main bus is negotiated or
    /// marked main in the frozen `BusGeometry`.
    #[test]
    fn negotiation_and_accepted_geometry_enforce_one_main_bus() {
        let six_ch = silent_channel_flags(6);
        let unnormalized = vec![
            declared(2, true, SpeakerArr::kStereo),
            declared(6, true, six_ch),
        ];

        assert_eq!(
            requested_arrangements(&unnormalized, Some(1)),
            vec![SpeakerArr::kMono, six_ch]
        );

        let (geometry, _) =
            build_accepted_geometry(&unnormalized, BusDirection::Input, |index| match index {
                0 => Some(SpeakerArr::kStereo),
                1 => Some(six_ch),
                _ => None,
            });
        assert_eq!(
            geometry,
            vec![
                BusGeometry {
                    channels: 2,
                    is_main: true,
                    default_active: true,
                    channels_known: true,
                },
                BusGeometry {
                    channels: 6,
                    is_main: false,
                    default_active: true,
                    channels_known: true,
                },
            ]
        );
    }
}
