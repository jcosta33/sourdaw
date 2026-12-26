use super::chain::{MidiFx, MidiFxParam};
use super::event_buffer::MidiEventBuffer;
use crate::plugin_slot::TransportState;

pub(super) const FNV_OFFSET_BASIS: u32 = 2_166_136_261;
const FNV_PRIME: u32 = 16_777_619;
pub const PROBABILITY_CUTOFF_RANGE: u64 = 1_u64 << 32;

/// Convert an arbitrary finite percentage to the fixed cutoff shared by all runtimes.
pub fn probability_percent_to_cutoff(probability_percent: f64) -> u64 {
    if !probability_percent.is_finite() || probability_percent <= 0.0 {
        return 0;
    }
    if probability_percent >= 100.0 {
        return PROBABILITY_CUTOFF_RANGE;
    }

    let scaled = (probability_percent / 100.0) * PROBABILITY_CUTOFF_RANGE as f64;
    scaled.ceil() as u64
}

#[inline]
fn mix_byte(hash: u32, value: u8) -> u32 {
    (hash ^ u32::from(value)).wrapping_mul(FNV_PRIME)
}

#[inline]
pub(super) fn mix_u32(mut hash: u32, value: u32) -> u32 {
    for byte in value.to_le_bytes() {
        hash = mix_byte(hash, byte);
    }
    hash
}

/// Hash a stable string identity before entering the audio thread.
pub fn hash_probability_id(value: &str) -> u32 {
    let code_unit_count = value.encode_utf16().count() as u32;
    let mut hash = mix_u32(FNV_OFFSET_BASIS, code_unit_count);
    for code_unit in value.encode_utf16() {
        hash = mix_byte(hash, (code_unit & 0xff) as u8);
        hash = mix_byte(hash, (code_unit >> 8) as u8);
    }
    hash
}

#[inline]
pub(super) fn avalanche(mut hash: u32) -> u32 {
    hash ^= hash >> 16;
    hash = hash.wrapping_mul(0x85eb_ca6b);
    hash ^= hash >> 13;
    hash = hash.wrapping_mul(0xc2b2_ae35);
    hash ^ (hash >> 16)
}

/// Allocation-free deterministic roll for a pre-hashed stable MIDI identity tuple.
#[inline]
pub fn deterministic_probability_roll(
    project_probability_seed: u32,
    clip_id_hash: u32,
    event_id_hash: u32,
    absolute_occurrence_index: u64,
) -> u32 {
    let mut hash = FNV_OFFSET_BASIS;
    hash = mix_u32(hash, project_probability_seed);
    hash = mix_u32(hash, clip_id_hash);
    hash = mix_u32(hash, event_id_hash);
    hash = mix_u32(hash, absolute_occurrence_index as u32);
    hash = mix_u32(hash, (absolute_occurrence_index >> 32) as u32);
    avalanche(hash)
}

#[derive(Default)]
pub struct ProbabilityEvaluator;

impl MidiFx for ProbabilityEvaluator {
    fn process_midi(
        &mut self,
        events: &mut MidiEventBuffer,
        _transport: &TransportState,
        _sample_rate: f32,
        _num_samples: usize,
    ) {
        events.retain_mut(|event| {
            if event.probability_cutoff >= PROBABILITY_CUTOFF_RANGE {
                return true;
            }
            if event.probability_cutoff == 0 {
                return false;
            }

            let roll = deterministic_probability_roll(
                event.project_probability_seed,
                event.clip_id_hash,
                event.event_id_hash,
                event.absolute_occurrence_index,
            );
            u64::from(roll) < event.probability_cutoff
        });
    }

    fn set_param(&mut self, _param: MidiFxParam, _value: f32) {}

    fn reset(&mut self) {}
}
