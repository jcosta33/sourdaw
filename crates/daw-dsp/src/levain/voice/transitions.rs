use super::super::mic::MAX_MIC_POSITIONS;
use super::super::types::*;
use super::super::zone::SamplePool;
use super::LevainVoice;
use super::NoteZones;
use crate::primitives::db_to_linear;

/// Per-sample increment for a crossfade that must span `crossfade_time_secs`.
///
/// The lower bound is the whole point. `tick` advances the crossfade by
/// accumulating this into an `f32` in `[0, 1)`, and an `f32` add is a no-op
/// once the addend falls below half the accumulator's ULP — which near 1.0 is
/// 2.98e-8. A rate under that stalls the ramp *permanently*: the voice stays
/// `crossfading`, never reaches its own zone at full level, and never runs the
/// completion branch that frees `crossfade_playback`. Measured on this code:
/// 300 s completes, 1000 s stops dead at `crossfade_amount == 0.5`, 3000 s at
/// 0.125, 10000 s at 0.0625.
///
/// `f32::EPSILON` (1.19e-7) is the floor. It is deliberately one binade above
/// the tightest correct bound rather than at it: the largest ULP in `[0, 1)`
/// is 5.96e-8, so `2^-24` (EPSILON/2) is the smallest increment that still
/// advances the accumulator everywhere, and EPSILON is twice that. The factor
/// of two buys nothing musical and costs nothing — it caps a crossfade at
/// ~175 s at 48 kHz instead of ~350 s, and every legato time this engine
/// produces on its own is between 20 ms and 150 ms — so the rounder constant
/// wins over the tighter one.
///
/// That ceiling is a representability limit, not a musical opinion. Only a
/// value the arithmetic cannot express at all is bent, and it is bent to the
/// longest fade that still completes rather than rejected.
///
/// Reachable from bank data: `crossfadeOutMs` is validated only as a
/// non-negative finite `f32`, so a manifest may legitimately carry `1e9`.
///
/// Audio-thread safe: arithmetic only.
#[inline]
pub(in crate::levain) fn crossfade_rate_for(crossfade_time_secs: f32, sample_rate: f32) -> f32 {
    let samples = (crossfade_time_secs * sample_rate).max(1.0);
    (1.0 / samples).max(f32::EPSILON)
}

impl LevainVoice {
    /// Begin a crossfade from this voice's current streams into `new_zones` —
    /// the crossfade-legato fallback for a slur with no recorded interval
    /// sample. Each mic position crosses from its own outgoing stream into
    /// its own zone for the new note; a position with no zone for it fades
    /// out. Each incoming stream starts at its outgoing stream's elapsed
    /// sample time, converted to the incoming recording's frame rate. A mic
    /// with no outgoing zone uses the outgoing lead stream's time.
    pub fn start_crossfade(
        &mut self,
        new_zones: &NoteZones,
        note: u8,
        crossfade_time_secs: f32,
        sample_rate: f32,
        pool: &SamplePool,
    ) {
        self.realism_attack_pending = false;
        self.legato_transition_crossfading = false;
        self.legato_transition_amount = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_rate = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_active = [false; MAX_MIC_POSITIONS];
        // The incoming note's dynamic layer, if any, is re-derived by the
        // engine after this call. Drop the outgoing attachment so a missing
        // incoming adjacent zone cannot leave the old-pitch layer sounding.
        self.layer_crossfade_playback = self.layer_secondary.clone();
        self.layer_crossfade_gain_primary = self.layer_gain_primary;
        self.layer_crossfade_gain_secondary = self.layer_gain_secondary;
        self.clear_dynamic_layer();
        let lead = &self.playback[self.lead_mic];
        let lead_rate = pool
            .get(lead.sample_id)
            .map_or(self.sample_rate, |sample| sample.sample_rate);
        let lead_time = (lead.position - f64::from(lead.start)) / f64::from(lead_rate);
        for (mic, (playback, outgoing)) in self
            .playback
            .iter_mut()
            .zip(self.crossfade_playback.iter_mut())
            .enumerate()
        {
            // Move current playback to crossfade slot.
            *outgoing = playback.clone();
            match new_zones.zone(mic) {
                Some(zone) => {
                    let elapsed = if outgoing.active {
                        let outgoing_rate = pool
                            .get(outgoing.sample_id)
                            .map_or(self.sample_rate, |sample| sample.sample_rate);
                        (outgoing.position - f64::from(outgoing.start)) / f64::from(outgoing_rate)
                    } else {
                        lead_time
                    };
                    playback.configure_with_pool(
                        &zone.sample,
                        note,
                        db_to_linear(zone.gain_db),
                        pool,
                        self.sample_rate,
                    );
                    let incoming_rate = pool
                        .get(playback.sample_id)
                        .map_or(self.sample_rate, |sample| sample.sample_rate);
                    playback
                        .seek_to(f64::from(playback.start) + elapsed * f64::from(incoming_rate));
                }
                None => playback.active = false,
            }
        }

        self.crossfade_amount = 0.0;
        self.crossfade_rate = crossfade_rate_for(crossfade_time_secs, sample_rate);
        self.crossfading = true;
        self.steal_crossfading = false;
        self.zone_id = new_zones.lead().id;
        self.mic_count = new_zones.mic_count();
        self.lead_mic = new_zones.lead_mic;
    }

    /// Begin a true-legato hand-over. `playback` already holds the freshly
    /// triggered sustain zones (set by `trigger()` just before this call); each
    /// position that was given a recording puts it in its own secondary stream
    /// and eases into its own sustain over that recording's authored hand-over
    /// time. A position with no recording keeps sounding its sustain at full
    /// weight from the first sample — it never borrows another position's
    /// recording and is never attenuated by a shared fade.
    pub fn start_legato_transition(
        &mut self,
        transitions: &[Option<SampleRef>; MAX_MIC_POSITIONS],
        crossfade_out_secs: &[f32; MAX_MIC_POSITIONS],
        note: u8,
        sample_rate: f32,
        pool: &SamplePool,
    ) {
        self.realism_attack_pending = false;
        self.legato_transition_crossfading = false;
        self.legato_transition_amount = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_rate = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_active = [false; MAX_MIC_POSITIONS];
        let mut any_transition = false;
        for mic in 0..MAX_MIC_POSITIONS {
            let recording = transitions[mic].filter(|_| self.playback[mic].active);
            match recording {
                Some(transition_sample) => {
                    self.crossfade_playback[mic].configure_with_pool(
                        &transition_sample,
                        note,
                        1.0,
                        pool,
                        sample_rate,
                    );
                    self.legato_transition_rate[mic] =
                        crossfade_rate_for(crossfade_out_secs[mic], sample_rate);
                    self.legato_transition_active[mic] = true;
                    any_transition = true;
                }
                None => self.crossfade_playback[mic].active = false,
            }
        }
        self.crossfade_amount = 0.0;
        self.crossfade_rate = 0.0;
        self.crossfading = any_transition;
        self.legato_transition_crossfading = any_transition;
        self.steal_crossfading = false;
    }
}
