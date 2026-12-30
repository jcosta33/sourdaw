use super::geometry::{arrangement_channels, silent_channel_flags, MAX_AUDIO_BUSES};
use super::{BusDirection, BusGeometry};
use crate::traits::{
    AudioPort, AudioPortConnection, AudioPortIdentity, AudioPortRole, AudioPortUnavailable,
    Vst3LiveAudioPortId,
};
use crate::vst3_host::read_string128;
use vst3::ComPtr;
use vst3::Steinberg::Vst::{
    BusInfo, BusInfo_::BusFlags_, BusTypes_, IAudioProcessor, IAudioProcessorTrait, IComponent,
    IComponentTrait, MediaTypes_, SpeakerArr, SpeakerArrangement, String128,
};
use vst3::Steinberg::{int32, kResultOk};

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
pub(super) struct DeclaredBus {
    description: Option<BusDescription>,
    pub(super) channels: usize,
    channels_known: bool,
    pub(super) is_main: bool,
    default_active: bool,
    pub(super) arrangement: SpeakerArrangement,
}

/// Refuse invalid counts before walking or allocating any bus arrays.
///
/// # Safety
/// The component must be initialised.
pub(super) unsafe fn checked_audio_bus_count(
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
pub(super) unsafe fn declared_buses(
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

/// Refresh each frozen row's fallback width and check whether the port
/// descriptions still match. A plug-in can adapt its widths even when
/// `setBusArrangements` returns false. Only the settled channel count can
/// stand in for unavailable arrangement readback.
///
/// # Safety
/// The component must be initialised and `count` must have been read from it.
pub(super) unsafe fn settle_bus_info(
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

/// Read back what the plugin actually runs with, which is the only answer a
/// block may be built from — a `setBusArrangements` that returned success is
/// still allowed to have agreed to something narrower.
///
/// # Safety
/// `processor` must be the audio processor of an initialised component, and
/// `count` must be the component's settled row count.
pub(super) unsafe fn accepted_geometry(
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

#[cfg(test)]
mod tests;
