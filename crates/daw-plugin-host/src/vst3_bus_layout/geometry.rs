use super::BusDirection;
use vst3::Steinberg::int32;
use vst3::Steinberg::Vst::{BusDirections_, SpeakerArr, SpeakerArrangement};

/// Channels the engine's plugin slots carry, and therefore the widest main bus
/// this host can feed or take.
pub const HOST_CHANNELS: usize = 2;

/// The most audio buses, per direction, this host will read from a plugin.
///
/// `getBusCount` is a plugin-supplied `int32`, so it is an untrusted loop bound
/// and an untrusted allocation size. Real plugins declare a handful; the bound
/// is the scanner's, for the same reason.
pub(super) const MAX_AUDIO_BUSES: int32 = 64;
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

impl BusDirection {
    pub(super) const fn label(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::Output => "output",
        }
    }

    pub(super) const fn vst3_code(self) -> int32 {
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

/// The first normalized main row is the only row the host can activate and map.
pub(crate) fn permitted_programme_row(buses: &[BusGeometry]) -> Option<(usize, usize)> {
    let (row, bus) = buses.iter().enumerate().find(|(_, bus)| bus.is_main)?;
    (1..=HOST_CHANNELS)
        .contains(&bus.channels)
        .then_some((row, bus.channels))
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

pub(super) fn refuse_unfeedable_main_bus(
    layout: &BusLayout,
    name: &str,
) -> Result<(), BusLayoutError> {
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
mod tests;
