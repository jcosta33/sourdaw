use crate::commands::graph_refusals::GraphRefusal;
use serde::Deserialize;
use std::fmt;
use std::ops::RangeInclusive;

/// The bank sample rates this store accepts, in Hz, inclusive at both ends.
///
/// Every rate a Chromium `AudioContext` decodes instrument material at lies
/// inside it, so the bound refuses nothing the renderer can stage. What it buys
/// is a bounded conversion ratio — 24 either way — and therefore a bounded
/// conversion buffer: [`resample_interleaved`] sizes its output by `to/from`,
/// so a bank declared at a rate near zero would ask for an allocation
/// thousands of times the material and abort the process rather than refuse.
/// Both factors of that ratio are held inside this range: the bank's own rate
/// at registration (`add_sample`) and the engine's rate at build
/// (`build_instance`).
pub(super) const BANK_SAMPLE_RATE_HZ: RangeInclusive<u32> = 8_000..=192_000;

// ── Wire layout ─────────────────────────────────────────────────────────────

/// One zone of a committed bank, in the worklet's `addZone` vocabulary.
///
/// `zoneId` is absent on purpose: the worklet numbers zones by the order it
/// posts them (`loadInstrumentFromManifest.ts` increments a local counter), so
/// the array's own order is the numbering and a second copy of it on the wire
/// could only disagree with itself.
///
/// `tuneCents`, `isRelease` and `loopMode` default because the worklet's own
/// message type marks them optional and reads an absent one as `0`, `false` and
/// "no loop" respectively.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevainZone {
    pub(super) sample_id: String,
    pub(super) articulation_id: u16,
    pub(super) root_note: u8,
    #[serde(default)]
    pub(super) tune_cents: f32,
    pub(super) lo_key: u8,
    pub(super) hi_key: u8,
    pub(super) lo_vel: u8,
    pub(super) hi_vel: u8,
    pub(super) rr_pos: u8,
    pub(super) rr_len: u8,
    pub(super) mic_id: u8,
    #[serde(default)]
    pub(super) is_release: bool,
    #[serde(default)]
    pub(super) loop_mode: String,
    pub(super) loop_start: u32,
    pub(super) loop_end: u32,
    pub(super) loop_crossfade: u32,
    pub(super) gain_db: f32,
    pub(super) attack: f32,
    pub(super) decay: f32,
    pub(super) sustain: f32,
    pub(super) release: f32,
}

/// One recorded true-legato transition, in the worklet's
/// `addLegatoTransition` vocabulary.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevainLegatoTransition {
    pub(super) sample_id: String,
    pub(super) interval: i8,
    pub(super) transition_type: String,
    pub(super) dynamic: String,
    pub(super) crossfade_out_ms: f32,
    #[serde(default)]
    pub(super) mic_id: Option<u8>,
}

/// What a commit carries: the zone map to build and the dimensions to build it
/// at.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevainBankLayout {
    pub(super) zones: Vec<LevainZone>,
    pub(super) legato_transitions: Vec<LevainLegatoTransition>,
    pub(super) num_articulations: u32,
    pub(super) num_mics: u32,
    #[serde(default)]
    pub(super) velocity_fallback: bool,
}

/// `LoopMode` as the worklet encodes it (`levainProcessor.ts`, the `addZone`
/// arm): the name crosses rather than the discriminant, so a mismatch is a
/// name rather than a silently wrong loop. An unrecognised name is "no loop",
/// which is the worklet's own fallthrough.
pub(super) fn loop_mode_id(name: &str) -> u8 {
    match name {
        "forward" => 1,
        "pingpong" => 2,
        _ => 0,
    }
}

/// `LEGATO_TRANSITION_TYPE_IDS`, ported verbatim from `levainProcessor.ts`.
/// An unrecognised name is `slurred`, the worklet's own `?? 0`.
pub(super) fn legato_transition_type_id(name: &str) -> u8 {
    match name {
        "portamento" => 1,
        _ => 0,
    }
}

/// `LEGATO_DYNAMIC_IDS`, ported verbatim from `levainProcessor.ts`. An
/// unrecognised name is `pp`, the worklet's own `?? 0`.
pub(super) fn legato_dynamic_id(name: &str) -> u8 {
    match name {
        "p" => 1,
        "mp" => 2,
        "mf" => 3,
        "f" => 4,
        "ff" => 5,
        _ => 0,
    }
}

// ── Errors ──────────────────────────────────────────────────────────────────

/// Why the bank store refused a step. `Display` is the text the renderer
/// receives.
#[derive(Debug)]
pub(crate) enum LevainBankError {
    EmptyBankKey,
    EmptyInstrumentId {
        bank_key: String,
    },
    EmptySampleId {
        bank_key: String,
    },
    SampleRateNotPositive {
        bank_key: String,
        sample_id: String,
    },
    SampleRateOutOfRange {
        bank_key: String,
        sample_id: String,
        sample_rate: f64,
    },
    UnsupportedChannelCount {
        bank_key: String,
        sample_id: String,
        channels: u32,
    },
    PcmLayout {
        bank_key: String,
        sample_id: String,
        /// Boxed so this one wide variant does not size every refusal.
        refusal: Box<GraphRefusal>,
    },
    DuplicateSample {
        bank_key: String,
        sample_id: String,
    },
    NoArticulations {
        bank_key: String,
        articulations: u32,
    },
    NoMics {
        bank_key: String,
        mics: u32,
    },
    ZoneSampleNotRegistered {
        bank_key: String,
        sample_id: String,
    },
    LegatoSampleNotRegistered {
        bank_key: String,
        sample_id: String,
    },
    BuildRateInvalid {
        bank_key: String,
        sample_rate: f32,
    },
    BuildRateOutOfRange {
        bank_key: String,
        sample_rate: f32,
    },
    BankNotRegistered {
        bank_key: String,
    },
    BankNotCommitted {
        bank_key: String,
    },
    InstrumentRefusedSample {
        bank_key: String,
        sample_id: String,
    },
    BuildZoneSampleMissing {
        bank_key: String,
        index: usize,
        sample_id: String,
    },
    BuildLegatoSampleMissing {
        bank_key: String,
        sample_id: String,
    },
    InstrumentRefusedZoneMap {
        bank_key: String,
        articulations: u32,
        mics: u32,
    },
    InstrumentRefusedCommit {
        bank_key: String,
    },
    BankNotOpened {
        bank_key: String,
    },
    BankAlreadyCommitted {
        bank_key: String,
    },
    ResamplerCreate(rubato::ResamplerConstructionError),
    ResamplerInput(audioadapter_buffers::SizeError),
    ResamplerOutput(audioadapter_buffers::SizeError),
    Resample(rubato::ResampleError),
}

impl fmt::Display for LevainBankError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyBankKey => f.write_str("Levain bank key must not be empty"),
            Self::EmptyInstrumentId { bank_key } => {
                write!(f, "levain bank '{bank_key}' names an empty instrument id")
            }
            Self::EmptySampleId { bank_key } => write!(
                f,
                "levain bank '{bank_key}' was handed a sample with an empty id"
            ),
            Self::SampleRateNotPositive {
                bank_key,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}' sample '{sample_id}': sample rate must be a positive, \
                 finite number"
            ),
            Self::SampleRateOutOfRange {
                bank_key,
                sample_id,
                sample_rate,
            } => write!(
                f,
                "levain bank '{bank_key}' sample '{sample_id}': sample rate {sample_rate} Hz lies \
                 outside the {} to {} Hz this backend converts banks across",
                BANK_SAMPLE_RATE_HZ.start(),
                BANK_SAMPLE_RATE_HZ.end()
            ),
            Self::UnsupportedChannelCount {
                bank_key,
                sample_id,
                channels,
            } => write!(
                f,
                "levain bank '{bank_key}' sample '{sample_id}': unsupported channel count \
                 {channels} (mono or stereo)"
            ),
            Self::PcmLayout {
                bank_key,
                sample_id,
                refusal,
            } => write!(
                f,
                "levain bank '{bank_key}' sample '{sample_id}': {refusal}"
            ),
            Self::DuplicateSample {
                bank_key,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}' already holds a sample under id '{sample_id}'"
            ),
            Self::NoArticulations {
                bank_key,
                articulations,
            } => write!(
                f,
                "levain bank '{bank_key}' declares {articulations} articulations; a bank holds at \
                 least one"
            ),
            Self::NoMics { bank_key, mics } => write!(
                f,
                "levain bank '{bank_key}' declares {mics} mic positions; a bank holds at least one"
            ),
            Self::ZoneSampleNotRegistered {
                bank_key,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}' has a zone naming sample '{sample_id}', which is not \
                 registered in it"
            ),
            Self::LegatoSampleNotRegistered {
                bank_key,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}' has a legato transition naming sample '{sample_id}', \
                 which is not registered in it"
            ),
            Self::BuildRateInvalid {
                bank_key,
                sample_rate,
            } => write!(
                f,
                "levain bank '{bank_key}' cannot build at sample rate {sample_rate}"
            ),
            Self::BuildRateOutOfRange {
                bank_key,
                sample_rate,
            } => write!(
                f,
                "levain bank '{bank_key}' cannot build at sample rate {sample_rate} Hz: it lies \
                 outside the {} to {} Hz this backend converts banks across",
                BANK_SAMPLE_RATE_HZ.start(),
                BANK_SAMPLE_RATE_HZ.end()
            ),
            Self::BankNotRegistered { bank_key } => {
                write!(
                    f,
                    "levain bank '{bank_key}' is not registered in this process"
                )
            }
            Self::BankNotCommitted { bank_key } => write!(
                f,
                "levain bank '{bank_key}' has not been committed, so it holds no zone map"
            ),
            Self::InstrumentRefusedSample {
                bank_key,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}': the instrument refused sample '{sample_id}'"
            ),
            Self::BuildZoneSampleMissing {
                bank_key,
                index,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}': zone {index} names sample '{sample_id}', which is not \
                 registered in it"
            ),
            Self::BuildLegatoSampleMissing {
                bank_key,
                sample_id,
            } => write!(
                f,
                "levain bank '{bank_key}': a legato transition names sample '{sample_id}', which \
                 is not registered in it"
            ),
            Self::InstrumentRefusedZoneMap {
                bank_key,
                articulations,
                mics,
            } => write!(
                f,
                "levain bank '{bank_key}': the instrument refused the zone map at {articulations} \
                 articulations and {mics} mic positions"
            ),
            Self::InstrumentRefusedCommit { bank_key } => write!(
                f,
                "levain bank '{bank_key}': the instrument refused to commit the staged bank"
            ),
            Self::BankNotOpened { bank_key } => write!(
                f,
                "levain bank '{bank_key}' has not been opened in this process"
            ),
            Self::BankAlreadyCommitted { bank_key } => write!(
                f,
                "levain bank '{bank_key}' is already committed; open it again to replace it"
            ),
            Self::ResamplerCreate(error) => {
                write!(f, "Failed to create the levain bank resampler: {error}")
            }
            Self::ResamplerInput(error) => write!(f, "Levain bank resampler input error: {error}"),
            Self::ResamplerOutput(error) => {
                write!(f, "Levain bank resampler output error: {error}")
            }
            Self::Resample(error) => write!(f, "Levain bank resample error: {error}"),
        }
    }
}

impl std::error::Error for LevainBankError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::PcmLayout { refusal, .. } => Some(refusal.as_ref()),
            Self::ResamplerCreate(source) => Some(source),
            Self::ResamplerInput(source) | Self::ResamplerOutput(source) => Some(source),
            Self::Resample(source) => Some(source),
            _ => None,
        }
    }
}
