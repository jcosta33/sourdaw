//! Audio-port identity, layout reporting and binding vocabulary shared by the
//! backends.

use std::sync::atomic::{AtomicU64, Ordering};

/// The direction of an audio port, relative to the plugin instance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioPortDirection {
    Input,
    Output,
}

/// The role the plugin reported for an audio port.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioPortRole {
    Main,
    Auxiliary,
}

/// An identity that can only be compared within the live VST3 layout that
/// issued it. VST3 provides no persistent bus identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct Vst3LiveAudioPortId(u64);

impl Vst3LiveAudioPortId {
    pub(crate) fn new() -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self(NEXT_ID.fetch_add(1, Ordering::Relaxed))
    }

    /// The opaque token carried through the engine callback.
    pub fn token(self) -> u64 {
        self.0
    }
}

/// Identity within one plugin instance and direction, independent of its API
/// array position. Retain the direction along with the identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AudioPortIdentity {
    /// The CLAP descriptor's port ID, scoped to the input or output direction.
    Clap(u32),
    /// An opaque live identifier. Every successful VST3 bus renegotiation
    /// issues new identifiers, even when the names and positions look the same.
    Vst3Live(Vst3LiveAudioPortId),
}

/// How the host has connected a port in the activated configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioPortConnection {
    /// The port carries the engine slot's main stereo pair (with mono adaptation).
    Programme,
    /// The existing programme path still carries audio without a verified endpoint.
    LegacyProgramme,
    /// The host activated this auxiliary input and reserved a detector buffer.
    /// The graph may feed the buffer from a scheduled strip or leave it silent.
    Detector,
    /// The host activated this auxiliary output and takes its signal into a Bus return.
    AuxReturn,
    /// The host gives this input no signal or takes no signal from this output.
    Disconnected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioPortUnavailable {
    /// The plugin did not supply readable port metadata or channel geometry.
    UnreadableMetadata,
    /// The port falls outside the host's supported mono and stereo audio layouts.
    UnsupportedLayout,
    /// The format's identity is invalid or shared by another port in this direction.
    AmbiguousIdentity,
}

/// The descriptor and current host connection of an instantiated audio port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioPort {
    pub direction: AudioPortDirection,
    pub name: Option<String>,
    pub role: Option<AudioPortRole>,
    /// Channel count confirmed for this activation.
    pub channels: Option<usize>,
    /// An unavailable descriptor cannot identify an endpoint for routing.
    pub availability: Result<AudioPortIdentity, AudioPortUnavailable>,
    pub connection: AudioPortConnection,
}

/// Legacy programme geometry retained when port descriptions cannot be used.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LegacyProgramme {
    /// Zero means no programme audio is fed in this direction.
    pub input_channels: usize,
    /// Zero means no programme audio is taken in this direction.
    pub output_channels: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioPortLayoutUnavailable {
    /// The plugin has no active processing configuration.
    Inactive,
    /// This runtime did not implement the port query.
    NotReported,
    /// The plugin did not report a usable count of audio ports.
    UnreadableMetadata { legacy_programme: LegacyProgramme },
    /// Port descriptions no longer match the configuration the host negotiated.
    ChangedDuringNegotiation { legacy_programme: LegacyProgramme },
}

/// A physical programme row in one direction, frozen before activation.
#[derive(Clone, Copy)]
pub(crate) struct ProgrammeBinding {
    pub row: usize,
    pub channels: usize,
}

impl ProgrammeBinding {
    pub fn legacy((row, channels): (usize, usize)) -> Self {
        Self { row, channels }
    }

    /// Admit the already-negotiated row through its endpoint identity. Only
    /// legacy layouts without a verified main descriptor retain positional
    /// routing; losing resolution after admission leaves the row disconnected.
    pub fn bind(
        (row, channels): (usize, usize),
        direction: AudioPortDirection,
        ports: &mut [AudioPort],
    ) -> Option<Self> {
        let candidate = ports
            .iter()
            .enumerate()
            .find(|(index, port)| {
                *index == row
                    && port.direction == direction
                    && port.role == Some(AudioPortRole::Main)
                    && port.channels == Some(channels)
            })
            .and_then(|(_, port)| port.availability.as_ref().ok());
        let Some(identity) = candidate else {
            if let Some(port) = ports.get_mut(row) {
                port.connection = AudioPortConnection::LegacyProgramme;
            }
            return Some(Self::legacy((row, channels)));
        };

        let resolved = Self::resolve(direction, ports, identity)?;
        if resolved.row != row || resolved.channels != channels {
            return None;
        }
        ports[resolved.row].connection = AudioPortConnection::Programme;
        Some(resolved)
    }

    pub(crate) fn resolve(
        direction: AudioPortDirection,
        ports: &[AudioPort],
        identity: &AudioPortIdentity,
    ) -> Option<Self> {
        let mut matches = ports.iter().enumerate().filter(|(_, port)| {
            port.direction == direction && port.availability.as_ref() == Ok(identity)
        });
        let (row, port) = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(Self {
            row,
            channels: port.channels?,
        })
    }
}

/// Scratch address valid only for the layout that issued it.
#[derive(Clone, Copy)]
pub struct ClapDetectorBinding {
    pub layout: u64,
    pub channel: usize,
}

/// A scratch address in the activated CLAP output layout.
#[derive(Clone, Copy)]
pub struct ClapAuxOutputBinding {
    pub layout: u64,
    pub channels: [usize; 2],
}

/// One receiving Bus input, with any earlier ordinary contributions intact.
pub struct ClapAuxOutput<'a> {
    pub binding: ClapAuxOutputBinding,
    pub mix_enabled: bool,
    pub activation_invalidated: &'a mut bool,
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
}

pub type ClapAuxOutputs<'a> = [Option<ClapAuxOutput<'a>>; 2];

#[derive(Clone, Copy)]
pub enum HostedDetectorBinding {
    Clap(ClapDetectorBinding),
    Vst3(u64),
}

/// A scratch address in the activated VST3 output layout.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Vst3AuxOutputBinding {
    pub token: u64,
    pub channels: usize,
}

/// One routable mono or stereo VST3 auxiliary output port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Vst3AuxOutputOption {
    pub port_name: String,
    pub channel_count: usize,
    pub layout_generation: u64,
}

#[derive(Clone, Copy)]
pub enum HostedAuxOutputBinding {
    Clap(ClapAuxOutputBinding),
    Vst3(Vst3AuxOutputBinding),
}

/// One receiving Bus input fed by a VST3 auxiliary output.
pub struct Vst3AuxOutput<'a> {
    pub binding: Vst3AuxOutputBinding,
    pub mix_enabled: bool,
    pub activation_invalidated: &'a mut bool,
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
}

pub type Vst3AuxOutputs<'a> = [Option<Vst3AuxOutput<'a>>; 2];

/// One receiving Bus input fed by a hosted auxiliary output of any format.
pub struct HostedAuxOutput<'a> {
    pub binding: HostedAuxOutputBinding,
    pub mix_enabled: bool,
    pub activation_invalidated: &'a mut bool,
    pub left: &'a mut [f32],
    pub right: &'a mut [f32],
}

pub type HostedAuxOutputs<'a> = [Option<HostedAuxOutput<'a>>; 2];
