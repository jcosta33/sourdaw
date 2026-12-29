use daw_dsp::levain::LevainInstance;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

use super::bank::{
    legato_dynamic_id, legato_transition_type_id, loop_mode_id, LevainBankError, LevainBankLayout,
    BANK_SAMPLE_RATE_HZ,
};
use super::resample::{resample_interleaved, scale_frames};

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

// ── Store ───────────────────────────────────────────────────────────────────

/// One registered file of a bank: the PCM as the renderer decoded it, plus the
/// conversions of it a build has already paid for.
#[derive(Debug)]
pub(super) struct LevainBankSample {
    sample_rate: u32,
    channels: u8,
    interleaved: Arc<[f32]>,
    /// Interleaved PCM at each engine rate a build has asked for. Shared, not
    /// owned: two devices built at one rate hold the same allocation, which is
    /// what keeps a second strip carrying the same instrument free.
    pub(super) resampled: HashMap<u32, Arc<[f32]>>,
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
pub(super) struct LevainBank {
    instrument_id: String,
    pub(super) samples: HashMap<String, LevainBankSample>,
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
    pub(super) banks: HashMap<String, LevainBank>,
}

impl LevainBankStore {
    /// Open an empty bank under `bank_key`, replacing whatever stood there.
    ///
    /// Replacing rather than refusing: the key names the bank's identity, and
    /// the renderer owns when that identity changes — the same law
    /// `register_timeline_sample` applies to a source id.
    pub(super) fn begin(
        &mut self,
        bank_key: &str,
        instrument_id: &str,
    ) -> Result<(), LevainBankError> {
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
    pub(super) fn add_sample(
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
    pub(super) fn commit(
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
    pub(super) fn release(&mut self, bank_key: &str) -> bool {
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
                transition.mic_id,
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
