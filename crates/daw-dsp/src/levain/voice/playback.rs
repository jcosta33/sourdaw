use super::super::types::{LoopMode, SampleId, SampleRef};
use super::super::zone::SamplePool;

// ---------------------------------------------------------------------------
// Cubic Hermite interpolation (default realtime quality)
// ---------------------------------------------------------------------------

/// 4-point cubic Hermite interpolation.
/// Good HF response, stable — the default for levain sample playback.
#[inline]
fn cubic_hermite(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

/// Source frames consumed per output frame: the sample's decoded rate over the
/// engine's output rate. One source frame per output frame is correct only when
/// the two rates match; a 44.1 kHz recording answered one frame at a time by a
/// 48 kHz engine finishes in 0.91875x its authored time and plays ~8.8% sharp.
/// A missing or degenerate rate pair falls back to 1.0 — the identity that
/// keeps a voice silent-free rather than inventing a ratio nothing measured.
#[inline]
fn playback_rate_ratio(source_rate: f32, output_rate: f32) -> f64 {
    if source_rate > 0.0 && output_rate > 0.0 {
        f64::from(source_rate) / f64::from(output_rate)
    } else {
        1.0
    }
}

// ---------------------------------------------------------------------------
// Sample playback state
// ---------------------------------------------------------------------------

/// Playback state for a single sample stream within a voice.
#[derive(Debug, Clone)]
pub struct SamplePlayback {
    pub sample_id: SampleId,
    pub root_key: u8,
    pub tune_cents: i16,
    pub start: u32,
    pub end: u32,
    pub loop_mode: LoopMode,
    pub loop_start: u32,
    pub loop_end: u32,
    pub loop_crossfade: u32,
    /// Current fractional position in the sample.
    pub position: f64,
    /// Effective playback speed ratio used by `read_sample` — equal to
    /// `base_speed` multiplied by any active pitch modulation (vibrato).
    pub speed: f64,
    /// Un-modulated playback speed for the note's pitch correction. Held
    /// separately so vibrato can modulate `speed` per block without losing
    /// the original note-vs-root-key transposition.
    pub base_speed: f64,
    pub active: bool,
    pub gain: f32,
}

impl SamplePlayback {
    pub fn new() -> Self {
        Self {
            sample_id: 0,
            root_key: 60,
            tune_cents: 0,
            start: 0,
            end: 0,
            loop_mode: LoopMode::NoLoop,
            loop_start: 0,
            loop_end: 0,
            loop_crossfade: 0,
            position: 0.0,
            speed: 1.0,
            base_speed: 1.0,
            active: false,
            gain: 1.0,
        }
    }

    /// Apply a pitch modulation in semitones (typically vibrato). The
    /// effective `speed` is recomputed once per block by the engine; the
    /// hot-path `read_sample` is unchanged. `0` semitones is the no-op
    /// case and skips the `exp2`.
    #[inline]
    pub fn apply_pitch_mod(&mut self, semitones: f32) {
        if semitones.abs() < 1e-5 {
            self.speed = self.base_speed;
        } else {
            self.speed = self.base_speed * (semitones as f64 / 12.0).exp2();
        }
    }

    /// Configure playback from a zone's sample ref for a given MIDI note.
    /// If `pool` is provided, resolves end=0 to the actual sample frame count.
    /// `output_rate` is the engine's output rate; the speed folds in the
    /// sample's own decoded rate against it so pitch and duration survive a
    /// rate change (issue #3715).
    pub fn configure_with_pool(
        &mut self,
        sample: &SampleRef,
        midi_note: u8,
        gain: f32,
        pool: &SamplePool,
        output_rate: f32,
    ) {
        self.sample_id = sample.sample_id;
        self.root_key = sample.root_key;
        self.tune_cents = sample.tune_cents;
        self.start = sample.start;
        // Resolve end=0 to actual sample length.
        self.end = if sample.end == 0 {
            pool.get(sample.sample_id)
                .map(|e| e.frame_count)
                .unwrap_or(0)
        } else {
            sample.end
        };
        self.loop_mode = sample.loop_mode;
        self.loop_start = sample.loop_start;
        self.loop_end = sample.loop_end;
        self.loop_crossfade = sample.loop_crossfade;
        self.position = sample.start as f64;
        self.gain = gain;
        self.active = true;

        // Compute playback speed for pitch correction, times the rate
        // conversion. Every stream — primary, legato crossfade, dynamic
        // layer — configures through here, so the ratio cannot be routed
        // around.
        let source_rate = pool
            .get(sample.sample_id)
            .map(|e| e.sample_rate)
            .unwrap_or(output_rate);
        let semitone_diff =
            midi_note as f64 - sample.root_key as f64 + sample.tune_cents as f64 / 100.0;
        self.base_speed =
            (semitone_diff / 12.0).exp2() * playback_rate_ratio(source_rate, output_rate);
        self.speed = self.base_speed;
    }

    /// Leave a sustain loop and let whatever remains of the recording play
    /// out once.
    ///
    /// SFZ names the two loop behaviours separately, and this engine's forward
    /// loop is the second of them. Under `loop_continuous` "the loop repeats if
    /// the loop end is reached during the release phase"; under `loop_sustain`
    /// the player "plays the loop while the note is held" and "during the
    /// release phase, there's no looping" — playback runs on from wherever the
    /// playhead is to the end of the sample, and whichever of the release
    /// envelope or the sample data ends first ends the note. Every Levain bank
    /// in this repo loops the *whole* sustain recording (`loopStart` 0,
    /// `loopEnd` = frame count) with a zero-frame seam crossfade, so a release
    /// that kept looping wraps the playhead straight back onto that
    /// recording's own attack transient underneath the release fade.
    ///
    /// Audio-thread safe: field writes only.
    #[inline]
    pub fn exit_loop(&mut self) {
        if self.loop_mode == LoopMode::NoLoop {
            return;
        }
        self.loop_mode = LoopMode::NoLoop;
        // Defensive, and narrower than it looks. `NoLoop` only ever ends a
        // stream by reaching `end`, so a backwards playhead would never end.
        // A `PingPong` reflection is the only thing that makes `speed`
        // negative, and for `playback` and `crossfade_playback` this flip is
        // redundant: `update_vibrato_block` runs for every active voice at the
        // top of every block and calls `apply_pitch_mod`, which reassigns
        // `speed` from the always-positive `base_speed` before any tick reads
        // it. `layer_secondary` now rides the same modulation (#4843), so the
        // flip is redundant there too. No shipped bank uses
        // `pingpong` — the 18 banks here declare only `forward` and `none` —
        // but the manifest schema and the worklet both accept it.
        if self.speed < 0.0 {
            self.speed = -self.speed;
        }
    }

    /// Place the playhead at `position`, folded into this stream's own range.
    ///
    /// Used by crossfade legato to start the incoming zone where the outgoing
    /// voice already is, rather than at the zone's first frame. `position` is
    /// in frames of *this* stream:
    /// wherever the held note had got to, the slurred note is at least that
    /// far past its own recorded onset, so the transition adds no second
    /// attack. Positions past the end fold back into the loop when there is
    /// one; a target zone that does not loop is a short or percussive
    /// articulation, where re-articulating from the start is the correct
    /// reading of a slur into it.
    ///
    /// Known limit of the fold: sustain lengths vary widely inside one bank —
    /// flute runs 5.99 s against violin's 15-16 s — so an outgoing playhead
    /// past the incoming zone's length is routine, and `p % L` then lands
    /// somewhere unrelated to where the player was, including the recording's
    /// own frame 0. It never sounds *worse* than the retrigger this replaces
    /// and costs nothing to compute, but it is arbitrary rather than musical.
    /// Matching the elapsed *fraction* of each recording, or clamping into the
    /// last loop iteration, would both be defensible; neither is implemented
    /// here because no shipped bank has a recorded interval sample to compare
    /// either against.
    #[inline]
    pub fn seek_to(&mut self, position: f64) {
        let start = self.start as f64;
        let end = self.end as f64;
        if end <= start || position <= start {
            self.position = start;
            return;
        }
        if position < end {
            self.position = position;
            return;
        }

        let loop_start = self.loop_start as f64;
        let loop_end = self.loop_end as f64;
        let loop_span = loop_end - loop_start;
        if self.loop_mode != LoopMode::NoLoop && loop_span > 0.0 {
            self.position = loop_start + (position - loop_start) % loop_span;
            return;
        }
        self.position = start;
    }

    #[inline]
    fn loop_crossfade_shadow(&self, pos_floor: usize) -> Option<(f32, usize)> {
        if self.loop_mode != LoopMode::Forward
            || self.loop_crossfade == 0
            || self.loop_end <= self.loop_start
        {
            return None;
        }
        let loop_length = self.loop_end - self.loop_start;
        let preroll = self.loop_start.saturating_sub(self.start);
        let span = self.loop_crossfade.min(loop_length).min(preroll);
        let crossfade_start = self.loop_end - span;
        if span > 0
            && pos_floor >= crossfade_start as usize
            && pos_floor < self.loop_end as usize
        {
            let progress =
                ((pos_floor as u32 - crossfade_start) as f32 / span as f32).clamp(0.0, 1.0);
            let shadow_frame = pos_floor - loop_length as usize;
            Some((progress, shadow_frame))
        } else {
            None
        }
    }

    #[inline]
    fn advance_position(&mut self) {
        self.position += self.speed;

        match self.loop_mode {
            LoopMode::NoLoop => {
                if self.position >= self.end as f64 {
                    self.active = false;
                }
            }
            LoopMode::Forward => {
                if self.loop_end > self.loop_start && self.position >= self.loop_end as f64 {
                    let loop_len = f64::from(self.loop_end.saturating_sub(self.loop_start));
                    if loop_len > 0.0 {
                        self.position = self.loop_start as f64
                            + (self.position - self.loop_end as f64) % loop_len;
                    }
                }
            }
            LoopMode::PingPong => {
                let loop_len = f64::from(self.loop_end.saturating_sub(self.loop_start));
                if loop_len > 0.0 && self.position >= self.loop_end as f64 {
                    // Reflect: reverse direction conceptually.
                    self.position = self.loop_end as f64 - (self.position - self.loop_end as f64);
                    self.speed = -self.speed;
                } else if self.position < self.loop_start as f64 && self.speed < 0.0 {
                    self.position =
                        self.loop_start as f64 + (self.loop_start as f64 - self.position);
                    self.speed = -self.speed;
                }
            }
        }
    }

    /// Read one stereo `(left, right)` frame with cubic Hermite interpolation.
    /// Mono sources return `(sample, sample)`.
    #[inline]
    pub fn read_sample(&mut self, pool: &SamplePool) -> (f32, f32) {
        if !self.active {
            return (0.0, 0.0);
        }

        let Some(entry) = pool.get(self.sample_id) else {
            self.active = false;
            return (0.0, 0.0);
        };
        if entry.channels == 0 {
            self.active = false;
            return (0.0, 0.0);
        }

        let data = &entry.data;
        let channels = entry.channels as usize;
        let frame_count = entry.frame_count as usize;

        // Get integer and fractional parts of position.
        let pos_floor = self.position as usize;
        let frac = (self.position - pos_floor as f64) as f32;

        // Linear loop-seam crossfade (audit F14): as playback approaches
        // `loop_end` inside the fade window of a forward loop, blend against
        // the material one loop length behind the playhead — the frames
        // leading into `loop_start`. The shadow ends exactly on `loop_start`
        // as the playhead reaches the seam, so the wrap lands on
        // already-matched audio. (Blending against `loop_start + offset`
        // instead ends the fade on an arbitrary interior frame and clicks
        // even on loops that were clean.) The fade consumes pre-roll — the
        // frames before `loop_start` — so its span shrinks to the pre-roll
        // available past the zone's start, and to the loop length; a loop
        // with no pre-roll plays unfaded rather than blending against
        // unrelated audio.
        let crossfade = self.loop_crossfade_shadow(pos_floor);

        if channels == 1 {
            let get = |frame: usize| -> f32 {
                if frame < frame_count && frame < data.len() {
                    data[frame]
                } else {
                    0.0
                }
            };

            let y0 = if pos_floor == 0 {
                get(0)
            } else {
                get(pos_floor - 1)
            };
            let y1 = get(pos_floor);
            let y2 = pos_floor.checked_add(1).map_or(0.0, get);
            let y3 = pos_floor.checked_add(2).map_or(0.0, get);

            let mut sample = cubic_hermite(y0, y1, y2, y3, frac);
            if let Some((progress, shadow_frame)) = crossfade {
                let shadow = get(shadow_frame);
                // Linear, not equal-power: tail and shadow are the same
                // sustained material a loop length apart — highly correlated —
                // and an equal-power fade of correlated signals bulges +3 dB
                // mid-window on every pass. Linear sums identical streams back
                // to the original exactly.
                sample = sample * (1.0 - progress) + shadow * progress;
            }

            self.advance_position();
            let out = sample * self.gain;
            return (out, out);
        }

        let get_pair = |frame: usize| -> (f32, f32) {
            if frame >= frame_count {
                return (0.0, 0.0);
            }
            let Some(idx) = frame.checked_mul(channels) else {
                return (0.0, 0.0);
            };
            let Some(end) = idx.checked_add(2) else {
                return (0.0, 0.0);
            };
            match data.get(idx..end) {
                Some([l, r]) => (*l, *r),
                _ => (0.0, 0.0),
            }
        };

        let (y0_l, y0_r) = if pos_floor == 0 {
            get_pair(0)
        } else {
            get_pair(pos_floor - 1)
        };
        let (y1_l, y1_r) = get_pair(pos_floor);
        let (y2_l, y2_r) = pos_floor.checked_add(1).map_or((0.0, 0.0), get_pair);
        let (y3_l, y3_r) = pos_floor.checked_add(2).map_or((0.0, 0.0), get_pair);

        let mut sample_l = cubic_hermite(y0_l, y1_l, y2_l, y3_l, frac);
        let mut sample_r = cubic_hermite(y0_r, y1_r, y2_r, y3_r, frac);
        if let Some((progress, shadow_frame)) = crossfade {
            let (shadow_l, shadow_r) = get_pair(shadow_frame);
            sample_l = sample_l * (1.0 - progress) + shadow_l * progress;
            sample_r = sample_r * (1.0 - progress) + shadow_r * progress;
        }

        self.advance_position();
        (sample_l * self.gain, sample_r * self.gain)
    }
}

impl Default for SamplePlayback {
    fn default() -> Self {
        Self::new()
    }
}
