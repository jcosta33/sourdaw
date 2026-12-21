//! The control-side Levain sample-bank store, and the commands that fill and
//! empty it.
//!
//! A sampler sounds the bank loaded into it and nothing else, and loading one
//! is a sequence of allocations the audio thread may not perform (ADR 0020).
//! So the renderer stages a bank here — `begin_levain_bank`, one
//! `register_levain_sample` per decoded file, `commit_levain_bank` carrying the
//! zone layout — and the graph mapper builds each Levain device's instance from
//! the committed bank at strip construction (`commands::graph::map_device`).
//! `release_levain_bank` is the other end of that: the store never evicts, so
//! a bank stands until the renderer's own lease on the instrument ends and
//! releases it.
//!
//! ## One vocabulary, two runtimes
//!
//! The field names a bank arrives under are the worklet's own upload protocol
//! (`src/modules/Levain/repositories/sampleLoader/loadInstrumentFromManifest.ts`
//! posts them; `src/modules/AudioEngine/worklets/levainProcessor.ts` translates
//! them into `LevainInstance` calls). This store accepts the same field
//! vocabulary and translates it identically, so a strip that moves between the
//! browser runtime and the native one sounds the same bank rather than a
//! second reading of it. The three string encodings the worklet translates —
//! `loopMode`, `transitionType`, `dynamic` — are ported verbatim below.
//!
//! ## Rates
//!
//! A bank is authored at whatever rate its files were decoded at, which is not
//! necessarily the rate the engine runs at. Conversion happens here, on the
//! control thread, at build time: the material is resampled once per target
//! rate and cached, because a device built at 48 kHz and another built at the
//! same rate later must not pay for the conversion twice.

use crate::commands::graph_refusals::GraphRefusal;
use crate::state::AppState;
use audioadapter_buffers::direct::InterleavedSlice;
use daw_dsp::levain::LevainInstance;
use rubato::{
    Async, FixedAsync, Indexing, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::ops::RangeInclusive;
use std::sync::Arc;

/// Note-voices one natively hosted Levain can sound at once.
///
/// The figure the web runtime builds its own instance with
/// (`new LevainInstance(sampleRate, 64)`,
/// `src/modules/AudioEngine/worklets/levainProcessor.ts`), so a strip that
/// moves between the two runtimes steals voices at the same point. `daw-engine`
/// holds the same figure for the instance it builds when no bank is named, and
/// keeps it private; spelling it again here is what lets the two agree by
/// having read the same source rather than by one importing the other's
/// accident.
const LEVAIN_MAX_VOICES: u32 = 64;

/// How many sinc taps the bank resampler runs, and the shape of its window.
///
/// The settings `commands::speech` already resamples microphone audio with,
/// reused rather than re-tuned: a bank is converted once, off the audio thread,
/// so quality is the only axis that matters and these are the crate's own
/// high-quality defaults.
const RESAMPLER_SINC_LEN: usize = 256;
const RESAMPLER_OVERSAMPLING: usize = 256;
const RESAMPLER_CHUNK_FRAMES: usize = 1024;
const RESAMPLER_CUTOFF: f32 = 0.95;
/// The widest ratio departure from the nominal one the resampler is built to
/// accept. The ratio never moves after construction here, so this is headroom
/// the crate requires rather than a range this caller uses.
const RESAMPLER_MAX_RELATIVE_RATIO: f64 = 2.0;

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
const BANK_SAMPLE_RATE_HZ: RangeInclusive<u32> = 8_000..=192_000;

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
    sample_id: String,
    articulation_id: u16,
    root_note: u8,
    #[serde(default)]
    tune_cents: f32,
    lo_key: u8,
    hi_key: u8,
    lo_vel: u8,
    hi_vel: u8,
    rr_pos: u8,
    rr_len: u8,
    mic_id: u8,
    #[serde(default)]
    is_release: bool,
    #[serde(default)]
    loop_mode: String,
    loop_start: u32,
    loop_end: u32,
    loop_crossfade: u32,
    gain_db: f32,
    attack: f32,
    decay: f32,
    sustain: f32,
    release: f32,
}

/// One recorded true-legato transition, in the worklet's
/// `addLegatoTransition` vocabulary.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevainLegatoTransition {
    sample_id: String,
    interval: i8,
    transition_type: String,
    dynamic: String,
    crossfade_out_ms: f32,
}

/// What a commit carries: the zone map to build and the dimensions to build it
/// at.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevainBankLayout {
    zones: Vec<LevainZone>,
    legato_transitions: Vec<LevainLegatoTransition>,
    num_articulations: u32,
    num_mics: u32,
    #[serde(default)]
    velocity_fallback: bool,
}

/// `LoopMode` as the worklet encodes it (`levainProcessor.ts`, the `addZone`
/// arm): the name crosses rather than the discriminant, so a mismatch is a
/// name rather than a silently wrong loop. An unrecognised name is "no loop",
/// which is the worklet's own fallthrough.
fn loop_mode_id(name: &str) -> u8 {
    match name {
        "forward" => 1,
        "pingpong" => 2,
        _ => 0,
    }
}

/// `LEGATO_TRANSITION_TYPE_IDS`, ported verbatim from `levainProcessor.ts`.
/// An unrecognised name is `slurred`, the worklet's own `?? 0`.
fn legato_transition_type_id(name: &str) -> u8 {
    match name {
        "portamento" => 1,
        _ => 0,
    }
}

/// `LEGATO_DYNAMIC_IDS`, ported verbatim from `levainProcessor.ts`. An
/// unrecognised name is `pp`, the worklet's own `?? 0`.
fn legato_dynamic_id(name: &str) -> u8 {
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

// ── Store ───────────────────────────────────────────────────────────────────

/// One registered file of a bank: the PCM as the renderer decoded it, plus the
/// conversions of it a build has already paid for.
#[derive(Debug)]
struct LevainBankSample {
    sample_rate: u32,
    channels: u8,
    interleaved: Arc<[f32]>,
    /// Interleaved PCM at each engine rate a build has asked for. Shared, not
    /// owned: two devices built at one rate hold the same allocation, which is
    /// what keeps a second strip carrying the same instrument free.
    resampled: HashMap<u32, Arc<[f32]>>,
}

impl LevainBankSample {
    /// This material at `to_hz`, converting and caching on first ask.
    fn data_at(&mut self, to_hz: u32) -> Result<Arc<[f32]>, LevainBankError> {
        if self.sample_rate == to_hz {
            return Ok(Arc::clone(&self.interleaved));
        }
        if let Some(cached) = self.resampled.get(&to_hz) {
            return Ok(Arc::clone(cached));
        }
        let (converted, _frames) =
            resample_interleaved(&self.interleaved, self.channels, self.sample_rate, to_hz)?;
        let converted: Arc<[f32]> = Arc::from(converted);
        self.resampled.insert(to_hz, Arc::clone(&converted));
        Ok(converted)
    }

    /// Decoded bytes this sample holds as registered.
    fn byte_len(&self) -> usize {
        self.interleaved.len() * std::mem::size_of::<f32>()
    }
}

/// One bank, staged or committed.
#[derive(Debug)]
struct LevainBank {
    instrument_id: String,
    samples: HashMap<String, LevainBankSample>,
    /// `None` until `commit` takes a layout. A bank with no layout has no zone
    /// map, so nothing built from it could sound — which is why building one
    /// refuses rather than returning a silent instance.
    layout: Option<LevainBankLayout>,
}

/// Every Levain bank this process holds, keyed by the bank key the renderer
/// names (the same key its worklet-side cache is keyed by).
///
/// The renderer owns bank lifetime, through `begin_levain_bank` and
/// `release_levain_bank`: its decoded-bank leases release when the last device
/// using an instrument goes away, and the release command is how that reaches
/// here. This store therefore holds exactly what the renderer has staged and
/// not released. **It does not evict** — unlike the bounded
/// `TimelineSamplePool`, nothing here drops a bank the renderer still names,
/// because a bank that vanished under a live device would refuse the next
/// graph batch that maps it.
///
/// Control-side only. The audio thread never reaches it: what crosses to the
/// engine is a fully built `LevainInstance`, constructed here.
#[derive(Debug, Default)]
pub struct LevainBankStore {
    banks: HashMap<String, LevainBank>,
}

impl LevainBankStore {
    /// Open an empty bank under `bank_key`, replacing whatever stood there.
    ///
    /// Replacing rather than refusing: the key names the bank's identity, and
    /// the renderer owns when that identity changes — the same law
    /// `register_timeline_sample` applies to a source id.
    fn begin(&mut self, bank_key: &str, instrument_id: &str) -> Result<(), LevainBankError> {
        if bank_key.is_empty() {
            return Err(LevainBankError::EmptyBankKey);
        }
        if instrument_id.is_empty() {
            return Err(LevainBankError::EmptyInstrumentId {
                bank_key: bank_key.to_string(),
            });
        }
        self.banks.insert(
            bank_key.to_string(),
            LevainBank {
                instrument_id: instrument_id.to_string(),
                samples: HashMap::new(),
                layout: None,
            },
        );
        Ok(())
    }

    /// Register one decoded file into a staged bank. `pcm` is interleaved f32
    /// little-endian, exactly as `register_timeline_sample` takes it.
    fn add_sample(
        &mut self,
        bank_key: &str,
        sample_id: &str,
        sample_rate: f64,
        channels: u32,
        pcm: &[u8],
    ) -> Result<usize, LevainBankError> {
        if sample_id.is_empty() {
            return Err(LevainBankError::EmptySampleId {
                bank_key: bank_key.to_string(),
            });
        }
        if !(sample_rate.is_finite() && sample_rate > 0.0) {
            return Err(LevainBankError::SampleRateNotPositive {
                bank_key: bank_key.to_string(),
                sample_id: sample_id.to_string(),
            });
        }
        let rate_hz = sample_rate.round() as u32;
        if !BANK_SAMPLE_RATE_HZ.contains(&rate_hz) {
            return Err(LevainBankError::SampleRateOutOfRange {
                bank_key: bank_key.to_string(),
                sample_id: sample_id.to_string(),
                sample_rate,
            });
        }
        let channels = match channels {
            1 | 2 => channels as usize,
            other => {
                return Err(LevainBankError::UnsupportedChannelCount {
                    bank_key: bank_key.to_string(),
                    sample_id: sample_id.to_string(),
                    channels: other,
                })
            }
        };
        let frames =
            crate::commands::graph::pcm_frame_count(pcm.len(), channels).map_err(|refusal| {
                LevainBankError::PcmLayout {
                    bank_key: bank_key.to_string(),
                    sample_id: sample_id.to_string(),
                    refusal: Box::new(refusal),
                }
            })?;

        let bank = self.staged_mut(bank_key)?;
        if bank.samples.contains_key(sample_id) {
            return Err(LevainBankError::DuplicateSample {
                bank_key: bank_key.to_string(),
                sample_id: sample_id.to_string(),
            });
        }
        let interleaved: Arc<[f32]> = pcm
            .as_chunks::<4>()
            .0
            .iter()
            .map(|word| f32::from_le_bytes([word[0], word[1], word[2], word[3]]))
            .collect();
        bank.samples.insert(
            sample_id.to_string(),
            LevainBankSample {
                sample_rate: rate_hz,
                channels: channels as u8,
                interleaved,
                resampled: HashMap::new(),
            },
        );
        Ok(frames)
    }

    /// Close a staged bank against its layout, refusing anything a build could
    /// only discover as a missing zone.
    fn commit(
        &mut self,
        bank_key: &str,
        layout: LevainBankLayout,
    ) -> Result<Value, LevainBankError> {
        if layout.num_articulations < 1 {
            return Err(LevainBankError::NoArticulations {
                bank_key: bank_key.to_string(),
                articulations: layout.num_articulations,
            });
        }
        if layout.num_mics < 1 {
            return Err(LevainBankError::NoMics {
                bank_key: bank_key.to_string(),
                mics: layout.num_mics,
            });
        }
        let bank = self.staged_mut(bank_key)?;
        for zone in &layout.zones {
            if !bank.samples.contains_key(&zone.sample_id) {
                return Err(LevainBankError::ZoneSampleNotRegistered {
                    bank_key: bank_key.to_string(),
                    sample_id: zone.sample_id.clone(),
                });
            }
        }
        for transition in &layout.legato_transitions {
            if !bank.samples.contains_key(&transition.sample_id) {
                return Err(LevainBankError::LegatoSampleNotRegistered {
                    bank_key: bank_key.to_string(),
                    sample_id: transition.sample_id.clone(),
                });
            }
        }
        let ack = serde_json::json!({
            "samples": bank.samples.len(),
            "zones": layout.zones.len(),
            "legatoTransitions": layout.legato_transitions.len(),
            "bytes": bank.samples.values().map(LevainBankSample::byte_len).sum::<usize>(),
        });
        bank.layout = Some(layout);
        Ok(ack)
    }

    /// Drop the bank under `bank_key` with every per-rate conversion it
    /// cached, answering whether one stood there.
    ///
    /// Idempotent by design: a key this process does not hold answers `false`
    /// rather than erroring, because the renderer releases a lease it may
    /// already have replaced, and a release that failed would leave the caller
    /// nothing to do about it.
    fn release(&mut self, bank_key: &str) -> bool {
        self.banks.remove(bank_key).is_some()
    }

    /// Whether `bank_key` names a bank a device could be built from.
    pub fn is_committed(&self, bank_key: &str) -> bool {
        self.banks
            .get(bank_key)
            .is_some_and(|bank| bank.layout.is_some())
    }

    /// Build one loaded `LevainInstance` from a committed bank, at the
    /// engine's own rate.
    ///
    /// The bank is staged into the instance directly rather than through
    /// `publish_sample_bank` / `attach_sample_bank`: that pair shares a bank
    /// between instances through a *thread-local* registry, which is the
    /// worklet's situation and not this one — every instance here is built on
    /// whichever control thread took the batch, so a publication would be
    /// invisible to the next build as often as not. The `Arc` cache above is
    /// what makes a second build of the same bank cheap instead.
    pub(crate) fn build_instance(
        &mut self,
        bank_key: &str,
        sample_rate: f32,
    ) -> Result<LevainInstance, LevainBankError> {
        if !(sample_rate.is_finite() && sample_rate > 0.0) {
            return Err(LevainBankError::BuildRateInvalid {
                bank_key: bank_key.to_string(),
                sample_rate,
            });
        }
        let engine_rate = sample_rate.round() as u32;
        if !BANK_SAMPLE_RATE_HZ.contains(&engine_rate) {
            return Err(LevainBankError::BuildRateOutOfRange {
                bank_key: bank_key.to_string(),
                sample_rate,
            });
        }
        let bank =
            self.banks
                .get_mut(bank_key)
                .ok_or_else(|| LevainBankError::BankNotRegistered {
                    bank_key: bank_key.to_string(),
                })?;
        // Field-wise so the layout can be read while the samples are converted
        // in place.
        let LevainBank {
            instrument_id,
            samples,
            layout,
        } = bank;
        let Some(layout) = layout.as_ref() else {
            return Err(LevainBankError::BankNotCommitted {
                bank_key: bank_key.to_string(),
            });
        };

        let mut instance = LevainInstance::new(sample_rate, LEVAIN_MAX_VOICES);
        instance.begin_sample_bank(instrument_id);

        // Sorted only so two builds of one bank number their samples
        // identically: the zones below address their material through
        // `engine_ids` by string id, so the order is not otherwise observable —
        // what it buys is that a diagnostic naming engine sample 3 means the
        // same file every run. Each id keeps the rate its material was decoded
        // at beside its engine id, for the loop points below.
        let mut ordered_samples: Vec<(&String, &mut LevainBankSample)> =
            samples.iter_mut().collect();
        ordered_samples.sort_unstable_by_key(|(sample_id, _)| *sample_id);
        let mut engine_ids: HashMap<String, (u32, u32)> = HashMap::new();
        for (sample_id, sample) in ordered_samples {
            let channels = sample.channels;
            let data = sample.data_at(engine_rate)?;
            let frames = data.len() / channels as usize;
            let engine_id = instance
                .add_sample(data.to_vec(), frames as u32, channels, sample_rate)
                .ok_or_else(|| LevainBankError::InstrumentRefusedSample {
                    bank_key: bank_key.to_string(),
                    sample_id: sample_id.clone(),
                })?;
            engine_ids.insert(sample_id.clone(), (engine_id, sample.sample_rate));
        }

        for (index, zone) in layout.zones.iter().enumerate() {
            let (engine_id, from_hz) = *engine_ids.get(&zone.sample_id).ok_or_else(|| {
                LevainBankError::BuildZoneSampleMissing {
                    bank_key: bank_key.to_string(),
                    index,
                    sample_id: zone.sample_id.clone(),
                }
            })?;
            // The authored loop points are frame indices into the material as
            // decoded, so a converted sample moves them with it — the same
            // rounding the conversion sizes its own output by, which is what
            // keeps a "loop to sample end" zone ending exactly at the converted
            // end.
            instance.add_zone(
                index as u32,
                engine_id,
                zone.articulation_id,
                zone.root_note,
                zone.tune_cents,
                zone.lo_key,
                zone.hi_key,
                zone.lo_vel,
                zone.hi_vel,
                zone.rr_pos,
                zone.rr_len,
                zone.mic_id,
                zone.is_release,
                loop_mode_id(&zone.loop_mode),
                scale_frames(zone.loop_start, from_hz, engine_rate),
                scale_frames(zone.loop_end, from_hz, engine_rate),
                scale_frames(zone.loop_crossfade, from_hz, engine_rate),
                zone.gain_db,
                zone.attack,
                zone.decay,
                zone.sustain,
                zone.release,
            );
        }

        for transition in &layout.legato_transitions {
            let (engine_id, _) = *engine_ids.get(&transition.sample_id).ok_or_else(|| {
                LevainBankError::BuildLegatoSampleMissing {
                    bank_key: bank_key.to_string(),
                    sample_id: transition.sample_id.clone(),
                }
            })?;
            instance.add_legato_transition(
                transition.interval,
                legato_transition_type_id(&transition.transition_type),
                legato_dynamic_id(&transition.dynamic),
                engine_id,
                transition.crossfade_out_ms,
            );
        }

        let built = if layout.velocity_fallback {
            instance
                .build_zone_map_with_velocity_fallback(layout.num_articulations, layout.num_mics)
        } else {
            instance.build_zone_map(layout.num_articulations, layout.num_mics)
        };
        if !built {
            return Err(LevainBankError::InstrumentRefusedZoneMap {
                bank_key: bank_key.to_string(),
                articulations: layout.num_articulations,
                mics: layout.num_mics,
            });
        }
        if !instance.commit_sample_bank() {
            return Err(LevainBankError::InstrumentRefusedCommit {
                bank_key: bank_key.to_string(),
            });
        }
        Ok(instance)
    }

    /// The bank under `bank_key`, refusing one that does not exist or that a
    /// commit has already closed.
    fn staged_mut(&mut self, bank_key: &str) -> Result<&mut LevainBank, LevainBankError> {
        let bank = self
            .banks
            .get_mut(bank_key)
            .ok_or_else(|| LevainBankError::BankNotOpened {
                bank_key: bank_key.to_string(),
            })?;
        if bank.layout.is_some() {
            return Err(LevainBankError::BankAlreadyCommitted {
                bank_key: bank_key.to_string(),
            });
        }
        Ok(bank)
    }
}

/// Where a frame index in material at `from_hz` lands once the material is
/// converted to `to_hz`.
///
/// The same rounding [`resample_interleaved`] sizes its output by, so the last
/// frame of a sample maps onto the last frame of its conversion.
fn scale_frames(frame: u32, from_hz: u32, to_hz: u32) -> u32 {
    if from_hz == to_hz {
        return frame;
    }
    (f64::from(frame) * f64::from(to_hz) / f64::from(from_hz)).round() as u32
}

/// Convert interleaved PCM from `from_hz` to `to_hz`, preserving channel
/// identity and answering exactly `round(frames · to / from)` frames, with the
/// resampler's startup delay off the head.
///
/// The resampler's output lags its input by `output_delay()` frames, so the
/// head of what it produces is interpolator warm-up rather than material. This
/// drives it directly instead of calling `process_all_into_buffer`, because
/// that method only trims the delay inside its whole-chunk loop: a clip no
/// longer than one chunk never enters that loop, keeps the warm-up at its head,
/// and loses exactly as much real material off its tail when the caller
/// truncates. Here the chunks, the partial remainder and the silent pumping
/// that flushes the delay are all fed by hand, and the answer is the frames at
/// `[delay, delay + target)` — the same trim for a 700-frame sample as for a
/// 44 100-frame one.
///
/// The target is this caller's own rounding rather than the crate's, so the
/// frame count can never disagree with the one the loop points above are
/// scaled by.
///
/// Deinterleaving is the adapter's job: `InterleavedSlice` presents the buffer
/// to rubato as channels, and the output adapter writes the converted channels
/// back interleaved, so no intermediate planar copy of the bank exists.
fn resample_interleaved(
    input: &[f32],
    channels: u8,
    from_hz: u32,
    to_hz: u32,
) -> Result<(Vec<f32>, u32), LevainBankError> {
    let channels = channels as usize;
    debug_assert_ne!(
        from_hz, to_hz,
        "a same-rate conversion is a caller defect: the material is already at the target rate"
    );
    let frames = input.len() / channels;
    if from_hz == to_hz || frames == 0 {
        return Ok((input.to_vec(), frames as u32));
    }
    let target_frames = scale_frames(frames as u32, from_hz, to_hz) as usize;

    let parameters = SincInterpolationParameters {
        sinc_len: RESAMPLER_SINC_LEN,
        f_cutoff: Some(RESAMPLER_CUTOFF),
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: RESAMPLER_OVERSAMPLING,
        window: WindowFunction::BlackmanHarris2,
    };
    let ratio = f64::from(to_hz) / f64::from(from_hz);
    let mut resampler = Async::<f32>::new_sinc(
        ratio,
        RESAMPLER_MAX_RELATIVE_RATIO,
        &parameters,
        RESAMPLER_CHUNK_FRAMES,
        channels,
        FixedAsync::Input,
    )
    .map_err(LevainBankError::ResamplerCreate)?;

    let delay = resampler.output_delay();
    let chunk_frames = resampler.input_frames_next();
    // Every call writes a whole output chunk wherever it is pointed, so the
    // buffer holds what the answer needs plus one chunk of headroom for the
    // call that reaches it.
    let capacity = delay + target_frames + resampler.output_frames_max();

    let source =
        InterleavedSlice::new(input, channels, frames).map_err(LevainBankError::ResamplerInput)?;
    let mut converted = vec![0.0_f32; capacity * channels];
    let mut indexing = Indexing {
        input_offset: 0,
        output_offset: 0,
        active_channels_mask: None,
        partial_len: None,
    };
    {
        let mut destination =
            InterleavedSlice::new_mut(converted.as_mut_slice(), channels, capacity)
                .map_err(LevainBankError::ResamplerOutput)?;
        let mut produced = 0usize;
        let mut frames_left = frames;
        while frames_left > chunk_frames {
            let (taken, made) = resampler
                .process_into_buffer(&source, &mut destination, Some(&indexing))
                .map_err(LevainBankError::Resample)?;
            frames_left -= taken;
            produced += made;
            indexing.input_offset += taken;
            indexing.output_offset += made;
        }
        if frames_left > 0 {
            indexing.partial_len = Some(frames_left);
            let (_taken, made) = resampler
                .process_into_buffer(&source, &mut destination, Some(&indexing))
                .map_err(LevainBankError::Resample)?;
            produced += made;
            indexing.output_offset += made;
        }
        // Silence from here on: the material is spent, and what is still owed
        // is the delay's worth of it the resampler has not let out yet.
        indexing.partial_len = Some(0);
        while produced < delay + target_frames {
            let (_taken, made) = resampler
                .process_into_buffer(&source, &mut destination, Some(&indexing))
                .map_err(LevainBankError::Resample)?;
            produced += made;
            indexing.output_offset += made;
        }
    }

    converted.truncate((delay + target_frames) * channels);
    converted.drain(..delay * channels);
    Ok((converted, target_frames as u32))
}

// ── Command bodies ──────────────────────────────────────────────────────────

/// Open an empty Levain bank under `bank_key`, replacing any bank already
/// there. Returns `{ "bankKey": … }`.
pub async fn begin_levain_bank(
    bank_key: String,
    instrument_id: String,
    state: &AppState,
) -> Result<Value, String> {
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    banks
        .begin(&bank_key, &instrument_id)
        .map_err(|error| error.to_string())?;
    Ok(serde_json::json!({ "bankKey": bank_key }))
}

/// Register one decoded file into a staged Levain bank. `pcm` is interleaved
/// f32 little-endian at `sample_rate`, `channels` 1 or 2. Returns
/// `{ "frames": n }`.
pub async fn register_levain_sample(
    bank_key: String,
    sample_id: String,
    sample_rate: f64,
    channels: u32,
    pcm: Vec<u8>,
    state: &AppState,
) -> Result<Value, String> {
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    let frames = banks
        .add_sample(&bank_key, &sample_id, sample_rate, channels, &pcm)
        .map_err(|error| error.to_string())?;
    Ok(serde_json::json!({ "frames": frames }))
}

/// Close a staged Levain bank against its zone layout, after which a device
/// naming this bank key can be built. Returns the bank's own totals.
pub async fn commit_levain_bank(
    bank_key: String,
    layout: Value,
    state: &AppState,
) -> Result<Value, String> {
    let layout: LevainBankLayout = serde_json::from_value(layout).map_err(|error| {
        format!("levain bank '{bank_key}' carries a layout this backend cannot read: {error}")
    })?;
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    banks
        .commit(&bank_key, layout)
        .map_err(|error| error.to_string())
}

/// Drop the Levain bank under `bank_key`, with its material and every
/// conversion of it. Returns `{ "bankKey": …, "released": bool }`.
///
/// This is how the renderer's decoded-bank lease reaches the native side: the
/// store holds a bank until this command takes it away, so a release that
/// never arrives is a bank that never goes. Releasing a key this process does
/// not hold answers `released: false`, not an error.
pub async fn release_levain_bank(bank_key: String, state: &AppState) -> Result<Value, String> {
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    let released = banks.release(&bank_key);
    Ok(serde_json::json!({ "bankKey": bank_key, "released": released }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::block_on_test;
    use serde_json::json;

    const BANK: &str = "strings@1";
    const SAMPLE: &str = "a3.wav";
    const NOTE: u8 = 69;
    const VELOCITY: u8 = 100;
    const RUN_FRAMES: usize = 128;

    /// One second of a 440 Hz sine at `rate`, mono, with 5 ms fades so the
    /// material has no edge transient of its own to mistake for content.
    fn sine(rate: u32) -> Vec<f32> {
        let frames = rate as usize;
        let fade = (rate as f32 * 0.005) as usize;
        (0..frames)
            .map(|frame| {
                let phase = std::f32::consts::TAU * 440.0 * (frame as f32) / (rate as f32);
                let gain = (frame.min(frames - 1 - frame) as f32 / fade as f32).min(1.0);
                phase.sin() * gain
            })
            .collect()
    }

    fn pcm_bytes(samples: &[f32]) -> Vec<u8> {
        samples
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect()
    }

    /// The one-zone layout every case here commits: full key and velocity
    /// range, no loop, and an envelope that opens instantly so a render of a
    /// few runs already carries the sample.
    fn one_zone_layout(sample_id: &str) -> Value {
        json!({
            "zones": [{
                "sampleId": sample_id,
                "articulationId": 0,
                "rootNote": NOTE,
                "loKey": 0,
                "hiKey": 127,
                "loVel": 0,
                "hiVel": 127,
                "rrPos": 0,
                "rrLen": 1,
                "micId": 0,
                "isRelease": false,
                "loopMode": "none",
                "loopStart": 0,
                "loopEnd": 0,
                "loopCrossfade": 0,
                "gainDb": 0.0,
                "attack": 0.0,
                "decay": 0.0,
                "sustain": 1.0,
                "release": 0.05
            }],
            "legatoTransitions": [],
            "numArticulations": 1,
            "numMics": 1
        })
    }

    /// A store holding one committed mono bank authored at `rate`.
    fn committed_bank(rate: u32) -> LevainBankStore {
        let mut store = LevainBankStore::default();
        store.begin(BANK, "strings").expect("the bank opens");
        store
            .add_sample(BANK, SAMPLE, f64::from(rate), 1, &pcm_bytes(&sine(rate)))
            .expect("the bank takes its one sample");
        store
            .commit(
                BANK,
                serde_json::from_value(one_zone_layout(SAMPLE)).expect("the layout reads"),
            )
            .expect("the bank commits");
        store
    }

    /// `frames` rendered from `instance`, driven the way the native body drives
    /// it: one `process` call per run, reading both channel buffers after it.
    fn render(instance: &mut LevainInstance, frames: usize) -> (Vec<f32>, Vec<f32>) {
        let mut left = Vec::with_capacity(frames);
        let mut right = Vec::with_capacity(frames);
        let mut rendered = 0;
        while rendered < frames {
            let run = (frames - rendered).min(RUN_FRAMES);
            let rendered_left = instance.process(run as u32);
            let rendered_right = instance.get_right_ptr();
            // SAFETY: `rendered_left` is the instrument's own left buffer,
            // sized at `LEVAIN_BLOCK_FRAMES` by its constructor and never
            // resized; `run` is at most `RUN_FRAMES`, well inside that, and
            // nothing mutates the instrument between the render and this read.
            left.extend_from_slice(unsafe { std::slice::from_raw_parts(rendered_left, run) });
            // SAFETY: `rendered_right` is the instrument's separate right
            // buffer, sized and left untouched exactly as the left one above.
            right.extend_from_slice(unsafe { std::slice::from_raw_parts(rendered_right, run) });
            rendered += run;
        }
        (left, right)
    }

    fn peak(samples: &[f32]) -> f32 {
        samples
            .iter()
            .fold(0.0_f32, |loudest, sample| loudest.max(sample.abs()))
    }

    /// The frequency implied by the rising zero crossings in `samples`,
    /// rendered at `rate`.
    fn implied_frequency(samples: &[f32], rate: f32) -> f32 {
        let mut first = None;
        let mut last = 0usize;
        let mut crossings = 0usize;
        for index in 1..samples.len() {
            if samples[index - 1] <= 0.0 && samples[index] > 0.0 {
                if first.is_none() {
                    first = Some(index);
                }
                last = index;
                crossings += 1;
            }
        }
        let first = first.expect("the rendered material crosses zero at least once");
        assert!(
            crossings > 2,
            "the rendered material has too few crossings to imply a frequency"
        );
        (crossings - 1) as f32 * rate / (last - first) as f32
    }

    fn within_one_percent(measured: f32, expected: f32) -> bool {
        (measured - expected).abs() / expected < 0.01
    }

    #[test]
    fn a_committed_bank_builds_an_instance_that_sounds_its_sample() {
        let mut store = committed_bank(48_000);

        let mut instance = store
            .build_instance(BANK, 48_000.0)
            .expect("a committed bank builds");
        instance.note_on_with_channel(NOTE, VELOCITY, 0);
        let (left, right) = render(&mut instance, RUN_FRAMES * 4);

        assert!(
            peak(&left) > 0.05 && peak(&right) > 0.05,
            "the built instance rendered silence, so nothing about the bank reached it: \
             left peak {}, right peak {}",
            peak(&left),
            peak(&right)
        );
    }

    #[test]
    fn velocity_fallback_reaches_native_sample_pcm() {
        fn rendered(enable: bool, velocity: u8, silent: bool) -> Vec<f32> {
            let mut store = LevainBankStore::default();
            store.begin(BANK, "strings").unwrap();
            let sample = sine(48_000);
            let sample = if silent {
                vec![0.0; sample.len()]
            } else {
                sample
            };
            store
                .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sample))
                .unwrap();
            let mut layout = one_zone_layout(SAMPLE);
            layout["zones"][0]["loVel"] = json!(96);
            if enable {
                layout["velocityFallback"] = json!(true);
            }
            store
                .commit(BANK, serde_json::from_value(layout).unwrap())
                .unwrap();
            let mut instance = store.build_instance(BANK, 48_000.0).unwrap();
            instance.note_on_with_channel(NOTE, velocity, 0);
            render(&mut instance, RUN_FRAMES * 4).0
        }
        fn sample_delta(enable: bool, velocity: u8) -> f32 {
            let audible = rendered(enable, velocity, false);
            let silent = rendered(enable, velocity, true);
            audible
                .iter()
                .zip(silent)
                .map(|(a, b)| (a - b).abs())
                .fold(0.0_f32, f32::max)
        }
        assert!(sample_delta(true, 32) > 0.001);
        assert!(sample_delta(false, 32) < 0.000001);
        assert!(sample_delta(false, 110) > 0.001);
    }

    #[test]
    fn a_bank_registered_at_one_rate_plays_in_tune_at_another() {
        const ENGINE_RATE: f32 = 48_000.0;
        let mut store = committed_bank(44_100);

        let mut instance = store
            .build_instance(BANK, ENGINE_RATE)
            .expect("a committed bank builds at the engine's rate");
        instance.note_on_with_channel(NOTE, VELOCITY, 0);
        let (left, _right) = render(&mut instance, 48_000);

        // Frames 4800..43200 skip the attack and the tail, so what is measured
        // is the steady part of the sample alone.
        let measured = implied_frequency(&left[4_800..43_200], ENGINE_RATE);
        assert!(
            within_one_percent(measured, 440.0),
            "the resampled bank sounded {measured} Hz, not the authored 440 Hz"
        );
        // What an unconverted build would have sounded: the sampler derives its
        // ratio from the material's declared rate against the engine's, so
        // handing 44.1 kHz material over as 48 kHz material plays it sharp by
        // exactly that ratio.
        let unconverted = 440.0 * 48_000.0 / 44_100.0;
        assert!(
            !within_one_percent(measured, unconverted),
            "the measured {measured} Hz is the unconverted figure {unconverted} Hz, so the \
             conversion did not happen"
        );
    }

    #[test]
    fn a_second_build_at_one_rate_reuses_the_cached_conversion() {
        let mut store = committed_bank(44_100);

        store
            .build_instance(BANK, 48_000.0)
            .expect("the first build converts");
        let first = Arc::clone(
            store.banks[BANK].samples[SAMPLE]
                .resampled
                .get(&48_000)
                .expect("the first build cached its conversion"),
        );
        store
            .build_instance(BANK, 48_000.0)
            .expect("the second build reuses");
        let second = Arc::clone(
            store.banks[BANK].samples[SAMPLE]
                .resampled
                .get(&48_000)
                .expect("the cache survives a second build"),
        );

        assert!(
            Arc::ptr_eq(&first, &second),
            "the second build converted the material again instead of reusing the cache"
        );
    }

    #[test]
    fn a_layout_naming_an_unregistered_sample_refuses_to_commit() {
        let mut store = LevainBankStore::default();
        store.begin(BANK, "strings").expect("the bank opens");
        store
            .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
            .expect("the bank takes its one sample");

        let refusal = store
            .commit(
                BANK,
                serde_json::from_value(one_zone_layout("c4.wav")).expect("the layout reads"),
            )
            .expect_err("a layout naming material the bank never took must refuse");

        assert!(matches!(
            refusal,
            LevainBankError::ZoneSampleNotRegistered { .. }
        ));
        let refusal = refusal.to_string();
        assert_eq!(
            refusal,
            "levain bank 'strings@1' has a zone naming sample 'c4.wav', which is not registered \
             in it"
        );
        assert!(
            refusal.contains("c4.wav") && refusal.contains(BANK),
            "the refusal must name the sample and the bank, got: {refusal}"
        );
    }

    #[test]
    fn a_sample_after_commit_refuses() {
        let mut store = committed_bank(48_000);

        let refusal = store
            .add_sample(BANK, "b3.wav", 48_000.0, 1, &pcm_bytes(&sine(48_000)))
            .expect_err("a committed bank must not take further material");

        assert!(matches!(
            refusal,
            LevainBankError::BankAlreadyCommitted { .. }
        ));
        let refusal = refusal.to_string();
        assert_eq!(
            refusal,
            "levain bank 'strings@1' is already committed; open it again to replace it"
        );
        assert!(
            refusal.contains(BANK),
            "the refusal must name the bank, got: {refusal}"
        );
    }

    #[test]
    fn a_sample_rate_outside_the_accepted_range_refuses() {
        let mut store = LevainBankStore::default();
        store.begin(BANK, "strings").expect("the bank opens");

        for rate in [48.0_f64, 1_000_000.0] {
            let refusal = store
                .add_sample(BANK, SAMPLE, rate, 1, &pcm_bytes(&[0.0; 8]))
                .expect_err("a rate outside the accepted range must refuse");
            assert!(matches!(
                refusal,
                LevainBankError::SampleRateOutOfRange { .. }
            ));
            let refusal = refusal.to_string();
            assert_eq!(
                refusal,
                format!(
                    "levain bank 'strings@1' sample 'a3.wav': sample rate {rate} Hz lies outside \
                     the 8000 to 192000 Hz this backend converts banks across"
                )
            );
            assert!(
                refusal.contains(SAMPLE) && refusal.contains(&format!("{rate}")),
                "the refusal must name the sample and the rate it read, got: {refusal}"
            );
        }

        store
            .add_sample(BANK, "hi.wav", 192_000.0, 1, &pcm_bytes(&[0.0; 8]))
            .expect("the top of the accepted range is inside it");
    }

    #[test]
    fn an_engine_rate_outside_the_accepted_range_refuses_to_build() {
        let mut store = committed_bank(44_100);

        for rate in [1e10_f32, 1_000.0] {
            let refusal = build_refusal_at(
                &mut store,
                rate,
                "an engine rate outside the accepted range must refuse to build",
            );
            assert!(
                refusal.contains(BANK) && refusal.contains(&format!("{rate}")),
                "the refusal must name the bank and the rate it read, got: {refusal}"
            );
        }

        store
            .build_instance(BANK, 192_000.0)
            .expect("the top of the accepted range is inside it");
    }

    #[test]
    fn a_duplicate_sample_id_refuses() {
        let mut store = LevainBankStore::default();
        store.begin(BANK, "strings").expect("the bank opens");
        store
            .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
            .expect("the bank takes its one sample");

        let refusal = store
            .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
            .expect_err("a second registration under one id must refuse");

        assert!(matches!(refusal, LevainBankError::DuplicateSample { .. }));
        let refusal = refusal.to_string();
        assert_eq!(
            refusal,
            "levain bank 'strings@1' already holds a sample under id 'a3.wav'"
        );
        assert!(
            refusal.contains(BANK) && refusal.contains(SAMPLE),
            "the refusal must name the bank and the sample, got: {refusal}"
        );
    }

    /// Why a build refused. `LevainInstance` carries no `Debug`, so
    /// `expect_err` is unavailable and the refusal is taken by pattern.
    fn build_refusal_at(store: &mut LevainBankStore, rate: f32, why: &str) -> String {
        match store.build_instance(BANK, rate) {
            Ok(_) => panic!("{why}"),
            Err(refusal) => refusal.to_string(),
        }
    }

    fn build_refusal(store: &mut LevainBankStore, why: &str) -> String {
        build_refusal_at(store, 48_000.0, why)
    }

    #[test]
    fn an_unknown_bank_refuses_to_build() {
        let refusal = build_refusal(
            &mut LevainBankStore::default(),
            "a bank this process never held must refuse to build",
        );

        assert!(
            refusal.contains(BANK),
            "the refusal must name the bank, got: {refusal}"
        );
    }

    #[test]
    fn an_uncommitted_bank_refuses_to_build() {
        let mut store = LevainBankStore::default();
        store.begin(BANK, "strings").expect("the bank opens");
        store
            .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
            .expect("the bank takes its one sample");

        let refusal = build_refusal(&mut store, "a bank with no zone map must refuse to build");

        assert!(
            refusal.contains(BANK),
            "the refusal must name the bank, got: {refusal}"
        );
    }

    #[test]
    fn begin_replaces_an_earlier_bank_under_the_same_key() {
        let mut store = committed_bank(48_000);
        store
            .build_instance(BANK, 48_000.0)
            .expect("the first bank builds");

        store.begin(BANK, "strings").expect("the bank reopens");

        let refusal = build_refusal(
            &mut store,
            "the replacement bank holds no zone map until it commits",
        );
        assert!(
            refusal.contains(BANK),
            "the refusal must name the bank, got: {refusal}"
        );

        store
            .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
            .expect("the replacement takes its sample");
        store
            .commit(
                BANK,
                serde_json::from_value(one_zone_layout(SAMPLE)).expect("the layout reads"),
            )
            .expect("the replacement commits");
        store
            .build_instance(BANK, 48_000.0)
            .expect("the replacement builds once it is committed");
    }

    #[test]
    fn resample_interleaved_keeps_channel_identity() {
        const FRAMES: usize = 4_410;
        let mut input = vec![0.0_f32; FRAMES * 2];
        for frame in 0..FRAMES {
            input[frame * 2] = frame as f32 / FRAMES as f32;
        }

        let (converted, frames) =
            resample_interleaved(&input, 2, 44_100, 48_000).expect("the conversion runs");

        assert_eq!(
            frames as usize,
            (FRAMES as f64 * 48_000.0 / 44_100.0).round() as usize,
            "the conversion answered a frame count the loop-point scaling would disagree with"
        );
        assert_eq!(converted.len(), frames as usize * 2);
        assert!(
            converted
                .iter()
                .skip(1)
                .step_by(2)
                .all(|sample| *sample == 0.0),
            "the silent right channel picked up material, so the channels were crossed"
        );
        let left: Vec<f32> = converted.iter().step_by(2).copied().collect();
        let middle = &left[left.len() / 20..left.len() - left.len() / 20];
        assert!(
            middle.windows(2).all(|pair| pair[1] >= pair[0]),
            "the converted ramp is not monotonic, so the left channel is not the ramp it was"
        );
    }

    /// The rates the startup-delay case authors at and converts to, and how
    /// long its material stays silent before it opens.
    const TRIM_SOURCE_RATE: u32 = 44_100;
    const TRIM_TARGET_RATE: u32 = 48_000;
    const TRIM_ONSET_FRAMES: usize = 200;
    /// What counts as material rather than the floor around it.
    const AUDIBLE: f32 = 0.01;

    /// `frames` of mono material at [`TRIM_SOURCE_RATE`]: silence until
    /// [`TRIM_ONSET_FRAMES`], then a 440 Hz tone opening over a 5 ms fade.
    ///
    /// The tone starts at its own peak so the fade alone decides when the
    /// material clears [`AUDIBLE`]. Starting it at a zero crossing would put
    /// the onset several frames past the silence for a reason that has nothing
    /// to do with the conversion, and this case is about where the onset moves.
    fn delayed_onset(frames: usize) -> Vec<f32> {
        let fade = (TRIM_SOURCE_RATE as f32 * 0.005) as usize;
        (0..frames)
            .map(|frame| {
                if frame < TRIM_ONSET_FRAMES {
                    return 0.0;
                }
                let voiced = frame - TRIM_ONSET_FRAMES;
                let phase =
                    std::f32::consts::TAU * 440.0 * (voiced as f32) / (TRIM_SOURCE_RATE as f32);
                phase.cos() * (voiced as f32 / fade as f32).min(1.0)
            })
            .collect()
    }

    /// The first frame of `samples` that clears [`AUDIBLE`].
    fn onset(samples: &[f32]) -> usize {
        samples
            .iter()
            .position(|sample| sample.abs() > AUDIBLE)
            .expect("the material becomes audible somewhere")
    }

    fn converted_frames_for(frames: usize) -> usize {
        (frames as f64 * f64::from(TRIM_TARGET_RATE) / f64::from(TRIM_SOURCE_RATE)).round() as usize
    }

    /// A conversion trims the resampler's startup delay at every clip length,
    /// so material keeps its place in time.
    ///
    /// 700 frames is shorter than the resampler's 1024-frame chunk and 4096 is
    /// several of them. The crate's own `process_all_into_buffer` trims the
    /// delay only inside its whole-chunk loop, so the short clip is the one
    /// that comes back with the interpolator's warm-up at its head — and, once
    /// the caller cuts it to the frame count the loop points are scaled by,
    /// with exactly that much real material missing off its tail.
    #[test]
    fn a_conversion_trims_the_startup_delay_at_every_clip_length() {
        for frames in [700_usize, 4_096] {
            let material = delayed_onset(frames);
            assert!(
                onset(&material).abs_diff(TRIM_ONSET_FRAMES) <= 4,
                "the fixture's own onset is frame {}, not the {TRIM_ONSET_FRAMES} the case \
                 measures the shift against",
                onset(&material)
            );

            let (converted, converted_frames) =
                resample_interleaved(&material, 1, TRIM_SOURCE_RATE, TRIM_TARGET_RATE)
                    .expect("the conversion runs");

            let expected_frames = converted_frames_for(frames);
            assert_eq!(
                converted_frames as usize, expected_frames,
                "a {frames}-frame clip answered a frame count the loop-point scaling disagrees with"
            );
            assert_eq!(converted.len(), expected_frames);

            let expected_onset = converted_frames_for(TRIM_ONSET_FRAMES);
            assert!(
                onset(&converted).abs_diff(expected_onset) <= 4,
                "a {frames}-frame clip converted with its onset at frame {}, not the \
                 {expected_onset} its place in time puts it at: the startup delay was not trimmed",
                onset(&converted)
            );
        }
    }

    /// The three string encodings, pair by pair, against the worklet's own
    /// tables: `LEGATO_TRANSITION_TYPE_IDS` and `LEGATO_DYNAMIC_IDS` at
    /// `src/modules/AudioEngine/worklets/levainProcessor.ts` lines 48-59, and
    /// the loop-mode arm of `addZone` at lines 535-543 of the same file.
    ///
    /// A name is what crosses the wire, so a table that shifted by one here
    /// would loop a zone the wrong way or pick a neighbouring dynamic layer —
    /// audible, and invisible to every case that only ever sends `"none"`.
    #[test]
    fn the_string_encodings_match_the_worklets_own_tables() {
        assert_eq!(loop_mode_id("none"), 0);
        assert_eq!(loop_mode_id("forward"), 1);
        assert_eq!(loop_mode_id("pingpong"), 2);
        assert_eq!(
            loop_mode_id("sideways"),
            0,
            "an unknown loop mode is no loop"
        );

        assert_eq!(legato_transition_type_id("slurred"), 0);
        assert_eq!(legato_transition_type_id("portamento"), 1);
        assert_eq!(
            legato_transition_type_id("glissando"),
            0,
            "an unknown transition type is slurred"
        );

        assert_eq!(legato_dynamic_id("pp"), 0);
        assert_eq!(legato_dynamic_id("p"), 1);
        assert_eq!(legato_dynamic_id("mp"), 2);
        assert_eq!(legato_dynamic_id("mf"), 3);
        assert_eq!(legato_dynamic_id("f"), 4);
        assert_eq!(legato_dynamic_id("ff"), 5);
        assert_eq!(legato_dynamic_id("fff"), 0, "an unknown dynamic is pp");
    }

    #[test]
    fn releasing_a_bank_drops_it_and_a_missing_key_is_not_an_error() {
        let mut store = committed_bank(48_000);

        assert!(
            store.release(BANK),
            "releasing a bank the store holds must report that it was there"
        );

        assert!(
            !store.is_committed(BANK),
            "the released bank is still committed, so nothing was dropped"
        );
        let refusal = build_refusal(&mut store, "a released bank must refuse to build");
        assert!(
            refusal.contains(BANK) && refusal.contains("not registered"),
            "a released bank must refuse as one this process never held, got: {refusal}"
        );
        assert!(
            !store.release(BANK),
            "releasing a key nothing holds must answer false rather than erroring"
        );
    }

    #[test]
    fn the_release_command_reports_the_bank_it_dropped_once() {
        let state = AppState::default();
        block_on_test(begin_levain_bank(
            BANK.to_string(),
            "strings".to_string(),
            &state,
        ))
        .expect("the begin command opens the bank");
        block_on_test(register_levain_sample(
            BANK.to_string(),
            SAMPLE.to_string(),
            48_000.0,
            1,
            pcm_bytes(&sine(48_000)),
            &state,
        ))
        .expect("the register command takes the sample");
        block_on_test(commit_levain_bank(
            BANK.to_string(),
            one_zone_layout(SAMPLE),
            &state,
        ))
        .expect("the commit command closes the bank");

        let first = block_on_test(release_levain_bank(BANK.to_string(), &state))
            .expect("the release command answers");
        let second = block_on_test(release_levain_bank(BANK.to_string(), &state))
            .expect("a second release answers rather than erroring");

        assert_eq!(first["bankKey"], json!(BANK));
        assert_eq!(first["released"], json!(true));
        assert_eq!(second["released"], json!(false));
        assert!(
            !state
                .levain_banks
                .lock()
                .expect("the bank lock opens")
                .is_committed(BANK),
            "the release left a store the mapper would still read as holding the bank"
        );
    }

    #[test]
    fn the_command_bodies_fill_the_state_the_mapper_reads() {
        let state = AppState::default();

        block_on_test(begin_levain_bank(
            BANK.to_string(),
            "strings".to_string(),
            &state,
        ))
        .expect("the begin command opens the bank");
        let registered = block_on_test(register_levain_sample(
            BANK.to_string(),
            SAMPLE.to_string(),
            48_000.0,
            1,
            pcm_bytes(&sine(48_000)),
            &state,
        ))
        .expect("the register command takes the sample");
        let committed = block_on_test(commit_levain_bank(
            BANK.to_string(),
            one_zone_layout(SAMPLE),
            &state,
        ))
        .expect("the commit command closes the bank");

        assert_eq!(registered["frames"], json!(48_000));
        assert_eq!(committed["samples"], json!(1));
        assert_eq!(committed["zones"], json!(1));
        assert_eq!(committed["legatoTransitions"], json!(0));
        assert_eq!(committed["bytes"], json!(48_000 * 4));
        assert!(
            state
                .levain_banks
                .lock()
                .expect("the bank lock opens")
                .is_committed(BANK),
            "the commands filled a store the mapper would read as holding no bank"
        );
    }
}
