//! Top-level engine wrapper for Knead Real-time pitch manipulation.

use crate::knead::psola::{psola_process_span, PsolaConfig};
use crate::knead::voicing::{is_voiced, VoicingConfig};
use crate::knead::yin::{yin_frame_fft, OverlapYinScratch, YinConfig};

/// Distance from the retune target, in semitones, at which the glide snaps.
const RETUNE_SETTLE_SEMITONES: f32 = 0.001;

/// One-pole step of the retune glide, `frame_ms` of output time wide.
///
/// The deadband is what makes the glide *terminate*: a one-pole approach
/// is asymptotic, and without a snap the residual would hold the applied
/// shift non-zero forever, pinning the analysis gate open on a clip that
/// has returned to unshifted. 0.001 st is 0.1 cent — an order of magnitude
/// under the ~1 cent that is audible on a sustained tone.
pub(crate) fn advance_retune_glide(
    applied_shift: &mut f32,
    target: f32,
    retune_speed_ms: f32,
    frame_ms: f32,
) {
    if retune_speed_ms <= 0.0 {
        *applied_shift = target;
        return;
    }
    let alpha = 1.0 - (-frame_ms / retune_speed_ms).exp();
    *applied_shift += (target - *applied_shift) * alpha;
    if (target - *applied_shift).abs() < RETUNE_SETTLE_SEMITONES {
        *applied_shift = target;
    }
}

pub struct KneadEngine {
    pub yin_cfg: YinConfig,
    pub voicing_cfg: VoicingConfig,

    // Scratch buffers to avoid RT allocations
    work_d: Vec<f32>,
    work_cmnd: Vec<f32>,
    yin_scratch: OverlapYinScratch,
    pitch_marks: Vec<usize>,
    target_f0_curve: Vec<f32>,
    grain_rate_curve: Vec<f32>,
    window_scratchpad: Vec<f32>,
    psola_l_buffer: Vec<f32>,
    psola_r_buffer: Vec<f32>,
    // Cross-frame continuity state. Each analysis frame is rendered from a
    // span of `t` history samples ++ the current frame, with synthesis
    // covering a margin of `t` samples before the frame start. The last `t`
    // samples of each frame's body are held and completed by the next
    // frame's margin (overlap-add), so frame boundaries stay COLA-continuous
    // instead of restarting at zero energy every 2048 samples.
    hist_l: Vec<f32>,
    hist_r: Vec<f32>,
    span_l: Vec<f32>,
    span_r: Vec<f32>,
    held_l: Vec<f32>,
    held_r: Vec<f32>,
    held_len: usize,
    // Grain overhang: the current frame's grains extend up to one target
    // period past the frame end. Those right tails cover the START of the
    // next frame (the next frame's own first center starts at
    // synth_phase > 0), so they are saved and overlap-added into the next
    // frame's body. Without them, frames whose lattice phase is large emit
    // a zero gap at the body start (measured 708 samples at a -30 to -12
    // crossing).
    overhang_l: Vec<f32>,
    overhang_r: Vec<f32>,
    overhang_len: usize,
    // Synthesis lattice phase carried across frames: the coordinate of the
    // next synthesis center relative to the current frame start. Without it
    // each frame restarts the lattice at 0 and 2048 mod P_t samples of
    // misalignment double-cover every frame boundary.
    synth_phase: f32,
    // Absolute count of analyzed samples; anchors the pitch-mark lattice so
    // marks land at a consistent signal phase in every frame instead of
    // drifting by 2048 mod P_s per frame.
    abs_pos: usize,

    // Accumulator buffers for RT block processing
    in_buffer_l: Vec<f32>,
    in_buffer_r: Vec<f32>,

    // Fixed-size output ring buffers to avoid allocations
    out_buffer_l: Vec<f32>,
    out_buffer_r: Vec<f32>,
    out_read_pos: usize,
    out_write_pos: usize,
    out_count: usize,

    pub shift_semitones: f32,
    /// The shift actually rendered this frame, gliding toward
    /// [`Self::shift_semitones`] at [`Self::retune_speed_ms`].
    ///
    /// Separate from the target because the target steps: it is recomputed
    /// per render quantum from the blob under the playhead, so every blob
    /// boundary is a discontinuity in it. Retune speed is the control that
    /// decides whether that discontinuity reaches the ear as a step or as a
    /// portamento, and it needs somewhere to put the intermediate value.
    applied_shift: f32,
    /// Glide time constant in milliseconds. `0` snaps — the hard, immediate
    /// arrival that is the whole point of the control's bottom end.
    retune_speed_ms: f32,
    /// Whether the spectral envelope stays put while the fundamental moves.
    /// Drives the frame's grain-rate curve; see `psola_process_span` for the
    /// mechanism.
    formant_preserve: bool,
    pub always_analyze: bool, // Set to true when UI is open to see pitch
    psola_cfg: PsolaConfig,

    current_f0: Option<f32>,
    current_periodicity: f32,
    is_actively_voiced: bool,
}

impl KneadEngine {
    pub fn new(sample_rate: f32) -> Self {
        Self::with_phase_offset(sample_rate, 0)
    }

    pub fn with_phase_offset(sample_rate: f32, phase_offset: usize) -> Self {
        let yin_cfg = YinConfig {
            sample_rate,
            ..YinConfig::default()
        };

        let tau_max = (sample_rate / yin_cfg.f0_min).ceil() as usize;
        let frame_size = yin_cfg.frame_size;
        let max_lag = tau_max.min(frame_size - 1);
        let initial_fill = phase_offset % frame_size;
        let mut in_buffer_l = Vec::with_capacity(frame_size);
        let mut in_buffer_r = Vec::with_capacity(frame_size);
        in_buffer_l.resize(initial_fill, 0.0);
        in_buffer_r.resize(initial_fill, 0.0);
        let ring_capacity = frame_size * 8;
        // Grain width follows the target period (≈2·P_t), so scratch must
        // cover the slowest reachable target — same sizing as the offline
        // path (f0 down to 10 Hz). The history margin is at most one
        // analysis frame; the hold/span buffers use the full max period.
        let scratch_size = (sample_rate / 20.0) as usize * 4;
        let tail_capacity = scratch_size / 2;

        Self {
            yin_cfg,
            voicing_cfg: VoicingConfig::default(),
            work_d: vec![0.0; tau_max + 1],
            work_cmnd: vec![1.0; tau_max + 1],
            yin_scratch: OverlapYinScratch::new(frame_size, max_lag),
            pitch_marks: Vec::with_capacity(256),
            target_f0_curve: vec![0.0; frame_size + tail_capacity],
            grain_rate_curve: vec![1.0; frame_size + tail_capacity],
            window_scratchpad: vec![0.0; scratch_size],
            psola_l_buffer: vec![0.0; frame_size + 2 * tail_capacity],
            psola_r_buffer: vec![0.0; frame_size + 2 * tail_capacity],
            hist_l: vec![0.0; tail_capacity],
            hist_r: vec![0.0; tail_capacity],
            span_l: vec![0.0; frame_size + tail_capacity],
            span_r: vec![0.0; frame_size + tail_capacity],
            held_l: vec![0.0; tail_capacity],
            held_r: vec![0.0; tail_capacity],
            held_len: 0,
            overhang_l: vec![0.0; tail_capacity],
            overhang_r: vec![0.0; tail_capacity],
            overhang_len: 0,
            synth_phase: 0.0,
            abs_pos: 0,
            in_buffer_l,
            in_buffer_r,
            out_buffer_l: vec![0.0; ring_capacity],
            out_buffer_r: vec![0.0; ring_capacity],
            out_read_pos: 0,
            out_write_pos: 0,
            out_count: 0,
            shift_semitones: 0.0,
            applied_shift: 0.0,
            retune_speed_ms: 0.0,
            formant_preserve: true,
            always_analyze: false,
            psola_cfg: PsolaConfig {
                sample_rate,
                ..PsolaConfig::default()
            },
            current_f0: None,
            current_periodicity: 0.0,
            is_actively_voiced: false,
        }
    }

    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32]) {
        let num_samples = left.len();
        let ring_cap = self.out_buffer_l.len();

        for i in 0..num_samples {
            self.in_buffer_l.push(left[i]);
            self.in_buffer_r.push(right[i]);

            if self.in_buffer_l.len() >= self.yin_cfg.frame_size {
                // Determine if we need to run YIN.
                //
                // `applied_shift` is in the gate as well as the target: a
                // glide that is still unwinding toward zero is still shifting
                // audio, and keying bypass off the target alone would cut the
                // glide off at the blob boundary — exactly the step the
                // retune-speed control exists to remove.
                let needs_analysis =
                    self.shift_semitones != 0.0 || self.applied_shift != 0.0 || self.always_analyze;

                if !needs_analysis {
                    // Flush any held tail from a preceding shifted frame
                    // before bypass passthrough (see the !shifted path).
                    for j in 0..self.held_len {
                        let l = self.held_l[j];
                        let r = self.held_r[j];
                        if self.out_count < ring_cap {
                            self.out_buffer_l[self.out_write_pos] = l;
                            self.out_buffer_r[self.out_write_pos] = r;
                            self.out_write_pos = (self.out_write_pos + 1) % ring_cap;
                            self.out_count += 1;
                        }
                    }
                    for j in 0..self.in_buffer_l.len() {
                        if self.out_count < ring_cap {
                            self.out_buffer_l[self.out_write_pos] = self.in_buffer_l[j];
                            self.out_buffer_r[self.out_write_pos] = self.in_buffer_r[j];
                            self.out_write_pos = (self.out_write_pos + 1) % ring_cap;
                            self.out_count += 1;
                        }
                    }
                    // Bypass: reset continuity state (a stale held tail would
                    // replay pre-bypass "ghost" audio at re-engage) and keep
                    // the raw-input history rolling so re-engage starts from
                    // current audio, not from before the bypass.
                    self.held_len = 0;
                    self.overhang_len = 0;
                    self.synth_phase = 0.0;
                    self.roll_history();
                } else {
                    self.analyze_and_shift();
                }

                self.in_buffer_l.clear();
                self.in_buffer_r.clear();
            }

            if self.out_count > 0 {
                left[i] = self.out_buffer_l[self.out_read_pos];
                right[i] = self.out_buffer_r[self.out_read_pos];
                self.out_read_pos = (self.out_read_pos + 1) % ring_cap;
                self.out_count -= 1;
            } else {
                left[i] = 0.0;
                right[i] = 0.0;
            }
        }
    }

    fn analyze_and_shift(&mut self) {
        // Advance the retune glide once per analysis frame, which is the rate
        // at which this engine can change its rendered pitch at all (the
        // target f0 is constant across a frame's synthesis lattice). The
        // control therefore resolves to `frame_size` samples, not to one.
        let frame_ms = self.in_buffer_l.len() as f32 * 1000.0 / self.yin_cfg.sample_rate;
        self.advance_retune_glide(frame_ms);

        let yin_res = yin_frame_fft(
            &self.in_buffer_l,
            &self.yin_cfg,
            &mut self.work_d,
            &mut self.work_cmnd,
            &mut self.yin_scratch,
        );

        self.current_f0 = yin_res.f0_hz;
        self.current_periodicity = yin_res.periodicity;
        self.is_actively_voiced =
            is_voiced(&self.in_buffer_l, yin_res.periodicity, &self.voicing_cfg);

        let frame_len = self.in_buffer_l.len();
        let mut shifted = false;

        if self.applied_shift != 0.0 && self.is_actively_voiced {
            if let Some(f0_val) = yin_res.f0_hz {
                let ratio = 2.0_f32.powf(self.applied_shift / 12.0);
                let target_f0 = f0_val * ratio;

                // Formant correction, decided per frame because the ratio it
                // tracks moves with the glide. Preserving is `1.0` (grains
                // copied, envelope fixed); not preserving reads each grain at
                // the pitch ratio so the envelope rides along.
                let grain_rate = if self.formant_preserve { 1.0 } else { ratio };

                // Output margin: one target period, capped at one frame so
                // the hold/completion bookkeeping stays inside this frame.
                // Input history depth covers the slower of target and source
                // period: two target periods keep margin grains inside the
                // span, two SOURCE periods guarantee ≥ 3 analysis marks in
                // every span — sizing to the target period alone would starve
                // bass upshifts (e.g. +18 st at 50 Hz) into unshifted
                // passthrough on a fifth of all frames.
                let target_period = self.yin_cfg.sample_rate / target_f0;
                let source_period = self.yin_cfg.sample_rate / f0_val;
                let t = (target_period.ceil() as usize)
                    .min(self.hist_l.len())
                    .min(frame_len);
                let h = (2 * (target_period.ceil() as usize))
                    .max(2 * (source_period.ceil() as usize))
                    .min(self.hist_l.len());

                // Frames whose target period exceeds the scratch capacity
                // cannot be shifted (every grain would bail, emitting
                // zeroed voiced audio). Treat them as unshiftable and fall
                // through to passthrough instead.
                let shiftable = 2 * (target_period.ceil() as usize) <= self.window_scratchpad.len();

                // Span = last h samples of raw input history ++ this frame.
                let hist_start = self.hist_l.len() - h;
                self.span_l[..h].copy_from_slice(&self.hist_l[hist_start..]);
                self.span_l[h..h + frame_len].copy_from_slice(&self.in_buffer_l);
                self.span_r[..h].copy_from_slice(&self.hist_r[hist_start..]);
                self.span_r[h..h + frame_len].copy_from_slice(&self.in_buffer_r);

                // TD-PSOLA analysis marks: one epoch per detected period,
                // in span coordinates, anchored to an absolute lattice
                // (k·P_s from stream start) so the mark phase does not drift
                // by 2048 mod P_s every frame — drift made grain content
                // phase jump per frame (per-frame level flutter).
                self.pitch_marks.clear();
                let period = self.yin_cfg.sample_rate / f0_val;
                let span_len = h + frame_len;
                let span_start_abs = self.abs_pos as f32 - h as f32;
                let k0 = (span_start_abs / period).ceil();
                let mut mark = k0 * period - span_start_abs;
                while mark < span_len as f32 {
                    if mark >= 0.0 {
                        self.pitch_marks.push(mark as usize);
                    }
                    mark += period;
                }

                if shiftable && self.pitch_marks.len() >= 3 {
                    shifted = true;
                    self.target_f0_curve[..span_len].fill(target_f0);
                    self.grain_rate_curve[..span_len].fill(grain_rate);

                    // Render output coordinates [0, frame_len) into the work
                    // buffer (work index = coordinate + t): grains near the
                    // frame start spill their left halves into the margin
                    // indices [0, t) — exactly the contributions needed to
                    // complete the previous frame's held tail. The render
                    // also captures the grain overhang [frame_len, frame_len
                    // + t) — the right tails that cover the start of the
                    // next frame. Synthesis starts at the carried lattice
                    // phase so no center is rendered by two frames.
                    let work_len = t + frame_len + t;
                    let end_t = psola_process_span(
                        &self.span_l[..span_len],
                        &self.pitch_marks,
                        &self.target_f0_curve,
                        &self.grain_rate_curve,
                        &self.psola_cfg,
                        &mut self.window_scratchpad,
                        &mut self.psola_l_buffer[..work_len],
                        h as isize,
                        t as isize,
                        self.synth_phase,
                        frame_len as f32,
                    );
                    psola_process_span(
                        &self.span_r[..span_len],
                        &self.pitch_marks,
                        &self.target_f0_curve,
                        &self.grain_rate_curve,
                        &self.psola_cfg,
                        &mut self.window_scratchpad,
                        &mut self.psola_r_buffer[..work_len],
                        h as isize,
                        t as isize,
                        self.synth_phase,
                        frame_len as f32,
                    );
                    // Carry the lattice phase into the next frame.
                    self.synth_phase = end_t - frame_len as f32;

                    let ring_cap = self.out_buffer_l.len();
                    let t_prev = self.held_len;

                    // Completed margin: previous held tail (coords
                    // [frame_len - t_prev, frame_len) of the previous frame)
                    // plus this render's margin grains at those coords.
                    for j in 0..t_prev {
                        let mut l = self.held_l[j];
                        let mut r = self.held_r[j];
                        let idx = j as isize + t as isize - t_prev as isize;
                        if idx >= 0 {
                            l += self.psola_l_buffer[idx as usize];
                            r += self.psola_r_buffer[idx as usize];
                        }
                        if self.out_count < ring_cap {
                            self.out_buffer_l[self.out_write_pos] = l;
                            self.out_buffer_r[self.out_write_pos] = r;
                            self.out_write_pos = (self.out_write_pos + 1) % ring_cap;
                            self.out_count += 1;
                        }
                    }

                    // Body: coords [0, frame_len - t), overlap-adding the
                    // previous frame's grain overhang (its right tails cover
                    // these coordinates; the current render's own first
                    // center starts at synth_phase > 0). Body/hold tiling is
                    // exact per frame: body [0, F - t) ++ next margin
                    // [F - t, F) covers every coordinate once, for any
                    // t_prev.
                    let ola = self.overhang_len.min(frame_len - t);
                    for j in 0..(frame_len - t) {
                        let idx = t + j;
                        let mut l = self.psola_l_buffer[idx];
                        let mut r = self.psola_r_buffer[idx];
                        if j < ola {
                            l += self.overhang_l[j];
                            r += self.overhang_r[j];
                        }
                        if self.out_count < ring_cap {
                            self.out_buffer_l[self.out_write_pos] = l;
                            self.out_buffer_r[self.out_write_pos] = r;
                            self.out_write_pos = (self.out_write_pos + 1) % ring_cap;
                            self.out_count += 1;
                        }
                    }

                    // Hold coords [frame_len - t, frame_len) for the next
                    // frame (work indices [frame_len, frame_len + t)), and
                    // the grain overhang [frame_len, frame_len + t) that
                    // covers the next frame's start (work indices
                    // [frame_len + t, frame_len + 2t)).
                    self.held_l[..t]
                        .copy_from_slice(&self.psola_l_buffer[frame_len..frame_len + t]);
                    self.held_r[..t]
                        .copy_from_slice(&self.psola_r_buffer[frame_len..frame_len + t]);
                    self.held_len = t;
                    self.overhang_l[..t]
                        .copy_from_slice(&self.psola_l_buffer[frame_len + t..frame_len + 2 * t]);
                    self.overhang_r[..t]
                        .copy_from_slice(&self.psola_r_buffer[frame_len + t..frame_len + 2 * t]);
                    self.overhang_len = t;
                }
            }
        }

        if !shifted {
            // Passthrough production: flush any held tail from the previous
            // shifted frame first — dropping it skipped up to one target
            // period of audio at shifted-to-unshiftable crossings. The ring
            // absorbs the one-time emission jitter on the crossing frame.
            let ring_cap = self.out_buffer_l.len();
            for j in 0..self.held_len {
                let l = self.held_l[j];
                let r = self.held_r[j];
                if self.out_count < ring_cap {
                    self.out_buffer_l[self.out_write_pos] = l;
                    self.out_buffer_r[self.out_write_pos] = r;
                    self.out_write_pos = (self.out_write_pos + 1) % ring_cap;
                    self.out_count += 1;
                }
            }
            self.held_len = 0;
            self.overhang_len = 0;
            self.synth_phase = 0.0;
            for i in 0..frame_len {
                if self.out_count < ring_cap {
                    self.out_buffer_l[self.out_write_pos] = self.in_buffer_l[i];
                    self.out_buffer_r[self.out_write_pos] = self.in_buffer_r[i];
                    self.out_write_pos = (self.out_write_pos + 1) % ring_cap;
                    self.out_count += 1;
                }
            }
        }

        self.abs_pos += frame_len;
        self.roll_history();
    }

    /// Roll the raw-input history forward with the current frame.
    fn roll_history(&mut self) {
        let frame_len = self.in_buffer_l.len();
        let t_max = self.hist_l.len();
        if frame_len >= t_max {
            self.hist_l
                .copy_from_slice(&self.in_buffer_l[frame_len - t_max..]);
            self.hist_r
                .copy_from_slice(&self.in_buffer_r[frame_len - t_max..]);
        } else {
            self.hist_l.copy_within(frame_len..t_max, 0);
            self.hist_l[t_max - frame_len..].copy_from_slice(&self.in_buffer_l);
            self.hist_r.copy_within(frame_len..t_max, 0);
            self.hist_r[t_max - frame_len..].copy_from_slice(&self.in_buffer_r);
        }
    }

    /// Group delay of `process_block`, in samples, for plugin delay compensation.
    ///
    /// `process_block` emits nothing until it has accumulated a full analysis
    /// frame. Walking the loop: samples 0..frame_size-2 push and read an empty
    /// ring (silence out); on sample `frame_size - 1` the push completes the frame,
    /// the whole frame is written to the ring, and the *same* iteration reads back
    /// ring slot 0 — which holds input sample 0. So output index `frame_size - 1`
    /// carries input index 0, and the delay is `frame_size - 1`, one sample short
    /// of a full frame. Steady state holds the same figure: every subsequent frame
    /// fill tops the ring back up before it drains.
    ///
    /// This is the delay at *zero shift* too — the non-analysing branch buffers
    /// identically — so it is unconditional and is exactly what PDC must offset.
    /// Measured, not assumed: `reported_latency_matches_measured_group_delay`
    /// recovers it bit-exactly from the engine's own output.
    pub fn latency_samples(&self) -> u32 {
        (self.yin_cfg.frame_size - 1) as u32
    }

    pub fn get_f0(&self) -> Option<f32> {
        self.current_f0
    }

    pub fn get_periodicity(&self) -> f32 {
        self.current_periodicity
    }

    pub fn is_voiced(&self) -> bool {
        self.is_actively_voiced
    }

    pub fn set_shift_semitones(&mut self, semitones: f32) {
        // Reset continuity state when re-engaging from bypass: a stale held
        // tail would replay pre-bypass audio at the next clip boundary.
        // `applied_shift` is in the test because a glide still unwinding is
        // still rendering — the engine never went to bypass, so there is
        // nothing stale to discard and discarding it would cut the glide.
        if self.shift_semitones == 0.0 && self.applied_shift == 0.0 && semitones != 0.0 {
            self.held_len = 0;
            self.overhang_len = 0;
            self.synth_phase = 0.0;
        }
        self.shift_semitones = semitones;
    }

    /// Retune speed, in milliseconds, for the glide from one blob's shift to
    /// the next. `0` snaps.
    ///
    /// The range and sense follow the pitch-corrector convention the panel
    /// already advertises (Antares Auto-Tune's Retune Speed, Waves Tune's
    /// Speed, Logic Flex Pitch): a time constant in ms where the fast end is
    /// the hard, immediately-arriving correction and the slow end lets the
    /// note slide into place. Non-finite input is refused rather than
    /// propagated into `exp()`.
    pub fn set_retune_speed_ms(&mut self, ms: f32) {
        if !ms.is_finite() {
            return;
        }
        self.retune_speed_ms = ms.max(0.0);
    }

    /// Whether the spectral envelope stays fixed while the fundamental moves.
    pub fn set_formant_preserve(&mut self, preserve: bool) {
        self.formant_preserve = preserve;
    }

    /// The shift being rendered right now, which trails
    /// [`Self::shift_semitones`] whenever the retune speed is above zero.
    pub fn applied_shift_semitones(&self) -> f32 {
        self.applied_shift
    }

    fn advance_retune_glide(&mut self, frame_ms: f32) {
        advance_retune_glide(
            &mut self.applied_shift,
            self.shift_semitones,
            self.retune_speed_ms,
            frame_ms,
        );
    }
}

#[cfg(test)]
mod retune_glide_tests {
    use super::*;

    const SR: f32 = 44_100.0;

    /// Frame duration in ms at the configured analysis frame — the glide's
    /// step size. Derived from the engine's own frame size rather than
    /// restated, so a change to `YinConfig::frame_size` moves the expectation
    /// with it instead of silently invalidating it.
    fn frame_ms(engine: &KneadEngine) -> f32 {
        engine.yin_cfg.frame_size as f32 * 1000.0 / engine.yin_cfg.sample_rate
    }

    /// The trajectory, not just the endpoints. A glide that jumped to the
    /// target on frame 1 and a glide that never moved both satisfy "ends at
    /// the target"; the interior samples are what separate them, and the
    /// expected values come from the one-pole law rather than from the code.
    #[test]
    fn glide_follows_the_one_pole_trajectory_at_interior_frames() {
        let mut engine = KneadEngine::new(SR);
        engine.set_retune_speed_ms(200.0);
        engine.set_shift_semitones(12.0);

        let step = frame_ms(&engine);
        let alpha = 1.0 - (-step / 200.0_f32).exp();

        let mut expected = 0.0_f32;
        for frame in 1..=5 {
            engine.advance_retune_glide(step);
            expected += (12.0 - expected) * alpha;
            let applied = engine.applied_shift_semitones();
            assert!(
                (applied - expected).abs() < 1e-4,
                "frame {frame}: applied {applied:.4} st, one-pole law says {expected:.4} st"
            );
            assert!(
                applied > 0.0 && applied < 12.0,
                "frame {frame}: applied {applied:.4} st left the open interval (0, 12) — \
                 a snap or a stall, not a glide"
            );
        }
    }

    /// Downward is not a mirror by construction — the deadband and the
    /// analysis gate both compare against zero, which is the destination in
    /// this direction and not in the other.
    #[test]
    fn glide_descends_through_interior_points_and_settles_exactly_on_zero() {
        let mut engine = KneadEngine::new(SR);
        engine.set_retune_speed_ms(200.0);
        engine.set_shift_semitones(12.0);
        engine.set_retune_speed_ms(0.0);
        engine.advance_retune_glide(frame_ms(&engine));
        assert_eq!(engine.applied_shift_semitones(), 12.0);

        engine.set_retune_speed_ms(200.0);
        engine.set_shift_semitones(0.0);
        let step = frame_ms(&engine);

        let mut seen_interior = 0;
        let mut frames_to_settle = 0;
        for frame in 1..400 {
            engine.advance_retune_glide(step);
            let applied = engine.applied_shift_semitones();
            if applied > 0.0 && applied < 12.0 {
                seen_interior += 1;
            }
            if applied == 0.0 {
                frames_to_settle = frame;
                break;
            }
        }
        assert!(
            seen_interior >= 5,
            "descent passed through only {seen_interior} interior values"
        );
        assert_eq!(
            engine.applied_shift_semitones(),
            0.0,
            "the deadband must land the glide exactly on the target, not near it"
        );
        // One-pole to within 0.001 of 12 st is ln(12/0.001) time constants;
        // computed, not copied off a run.
        let expected_frames = ((12.0_f32 / RETUNE_SETTLE_SEMITONES).ln() * 200.0 / step).ceil();
        assert!(
            (frames_to_settle as f32 - expected_frames).abs() <= 2.0,
            "settled in {frames_to_settle} frames, one-pole law says ~{expected_frames:.0}"
        );
    }

    /// The bottom of the range is a hard snap, which is the behaviour every
    /// existing engine test was written against.
    #[test]
    fn retune_speed_zero_snaps_within_one_frame() {
        let mut engine = KneadEngine::new(SR);
        engine.set_shift_semitones(-5.0);
        engine.advance_retune_glide(frame_ms(&engine));
        assert_eq!(engine.applied_shift_semitones(), -5.0);
    }

    /// A non-finite write must not reach `exp()`, where it would poison every
    /// subsequent glide step into NaN and silence the engine.
    #[test]
    fn non_finite_retune_speed_is_refused() {
        let mut engine = KneadEngine::new(SR);
        engine.set_retune_speed_ms(120.0);
        engine.set_retune_speed_ms(f32::NAN);
        engine.set_shift_semitones(12.0);
        engine.advance_retune_glide(frame_ms(&engine));
        let applied = engine.applied_shift_semitones();
        assert!(applied.is_finite(), "glide produced {applied}");
        assert!(
            applied > 0.0 && applied < 12.0,
            "the refused write must leave the previous 120 ms in force, got {applied:.4} st"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    /// Harmonically rich periodic signal. PSOLA is epoch-based: it respaces
    /// pitch epochs, which a pure sine does not have — a sine is pathological
    /// input for any TD-PSOLA shifter, real material is harmonic.
    fn pitched(freq: f32, sample_rate: f32, n: usize) -> f32 {
        let mut s = 0.0_f32;
        for h in 1..=8 {
            s += (TAU * freq * h as f32 * n as f32 / sample_rate).sin() / h as f32;
        }
        s * 0.8
    }

    /// Feed stereo input through the engine in 128-sample blocks (the
    /// AudioWorklet pattern) and collect the processed output. `invert_right`
    /// flips the right channel's polarity so a right-equals-left collapse is
    /// detectable via correlation.
    fn run_engine(
        engine: &mut KneadEngine,
        freq_l: f32,
        freq_r: f32,
        sample_rate: f32,
        seconds: f32,
        invert_right: bool,
    ) -> (Vec<f32>, Vec<f32>) {
        let total = (sample_rate * seconds) as usize;
        let mut out_l = Vec::with_capacity(total);
        let mut out_r = Vec::with_capacity(total);
        let sign = if invert_right { -1.0 } else { 1.0 };
        let mut n = 0usize;
        while n < total {
            let block = (total - n).min(128);
            let mut left: Vec<f32> = (0..block)
                .map(|i| pitched(freq_l, sample_rate, n + i))
                .collect();
            let mut right: Vec<f32> = (0..block)
                .map(|i| sign * pitched(freq_r, sample_rate, n + i))
                .collect();
            engine.process_block(&mut left, &mut right);
            out_l.extend_from_slice(&left);
            out_r.extend_from_slice(&right);
            n += block;
        }
        (out_l, out_r)
    }

    /// Dominant epoch rate of a signal slice via autocorrelation: the
    /// smallest lag whose peak reaches 60% of the global maximum. PSOLA
    /// octave-up repeats each source grain, so the shifted output keeps
    /// residual source-rate correlation alongside the new epoch rate — a
    /// plain global-max estimate flips between the two, while the epoch rate
    /// (perceived pitch) is the smallest strong peak.
    fn estimate_f0(samples: &[f32], sample_rate: f32) -> Option<f32> {
        if samples.len() < 2048 {
            return None;
        }
        let lo = (sample_rate / 1000.0) as usize;
        let hi = ((sample_rate / 50.0) as usize).min(samples.len() / 2);
        let mut r = vec![0.0_f32; hi + 1];
        for tau in lo..=hi {
            let mut acc = 0.0_f32;
            for i in 0..samples.len() - tau {
                acc += samples[i] * samples[i + tau];
            }
            r[tau] = acc;
        }
        let global = r[lo..=hi].iter().cloned().fold(0.0_f32, f32::max);
        if global <= 0.0 {
            return None;
        }
        let threshold = 0.6 * global;
        for tau in lo..hi {
            if r[tau] >= threshold && r[tau] >= r[tau - 1] && r[tau] > r[tau + 1] {
                return Some(sample_rate / tau as f32);
            }
        }
        let mut best_tau = lo;
        for tau in lo..=hi {
            if r[tau] > r[best_tau] {
                best_tau = tau;
            }
        }
        Some(sample_rate / best_tau as f32)
    }

    /// Median per-window f0 across the tail of a processed signal. The RT
    /// engine re-detects f0 per 2048-sample frame and individual frames can
    /// fall back to passthrough when YIN/voicing reject the frame, so a
    /// single-window estimate is brittle; the median pins the dominant
    /// behavior.
    fn median_tail_f0(samples: &[f32], sample_rate: f32) -> f32 {
        let mut estimates: Vec<f32> = samples[SKIP..]
            .chunks(2048)
            .filter_map(|chunk| estimate_f0(chunk, sample_rate))
            .collect();
        estimates.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        assert!(!estimates.is_empty(), "no pitch detected in output tail");
        estimates[estimates.len() / 2]
    }

    fn rms(samples: &[f32]) -> f32 {
        (samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32).sqrt()
    }

    // The engine buffers one YIN frame before producing analyzed output; skip
    // latency + detector warm-up before measuring.
    const SKIP: usize = 4096;

    /// Signal-in/signal-out: zero shift must pass the signal through.
    #[test]
    fn zero_shift_passes_signal_through() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(0.0);
        let (out_l, _) = run_engine(&mut engine, 220.0, 220.0, sr, 0.5, false);
        let tail = &out_l[SKIP..];
        assert!(
            rms(tail) > 0.4,
            "zero-shift output lost the signal (rms={:.3})",
            rms(tail)
        );
        let f0 = median_tail_f0(&out_l, sr);
        let err = (f0 - 220.0).abs() / 220.0;
        assert!(err < 0.05, "zero-shift f0 {f0:.1} Hz, expected ~220 Hz");
    }

    /// Signal-in/signal-out: +12 semitones on a voiced input must double the
    /// output fundamental.
    #[test]
    fn octave_up_shift_doubles_fundamental() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(12.0);
        let (out_l, _) = run_engine(&mut engine, 220.0, 220.0, sr, 1.0, false);
        let f0 = median_tail_f0(&out_l, sr);
        let err_cents = 1200.0 * (f0 / 440.0).log2().abs();
        assert!(
            err_cents < 60.0,
            "shifted f0 {f0:.1} Hz, expected ~440 Hz ({err_cents:.0} cents off)"
        );
    }

    /// Signal-in/signal-out: the shift path must not collapse stereo. Feed the
    /// right channel polarity-inverted: if the right output is the left result
    /// copied over, the channels correlate +1; if right is processed from right
    /// input, they correlate ≈ −1.
    #[test]
    fn shift_preserves_stereo_separation() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(12.0);
        let (out_l, out_r) = run_engine(&mut engine, 220.0, 220.0, sr, 1.0, true);

        // Both channels shift to the octave up...
        let f0_r = median_tail_f0(&out_r, sr);
        let err_cents = 1200.0 * (f0_r / 440.0).log2().abs();
        assert!(
            err_cents < 60.0,
            "right shifted f0 {f0_r:.1} Hz, expected ~440 Hz ({err_cents:.0} cents off)"
        );

        // ...and the right output is the right input processed, not a copy
        // of the left result.
        let mut dot = 0.0f32;
        let mut e_l = 0.0f32;
        let mut e_r = 0.0f32;
        for i in SKIP..out_l.len() {
            dot += out_l[i] * out_r[i];
            e_l += out_l[i] * out_l[i];
            e_r += out_r[i] * out_r[i];
        }
        let corr = dot / (e_l.sqrt() * e_r.sqrt()).max(1e-9);
        assert!(
            corr < 0.0,
            "stereo collapsed to dual-mono: L/R correlation {corr:.2}, expected < 0 for inverted right"
        );
    }

    /// Grain width follows the target period; a downshift whose target period
    /// is longer than the analysis frame must still sound.
    #[test]
    fn downshift_beyond_frame_period_still_sounds() {
        let sr = 48000.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(-14.0);
        let (out_l, _) = run_engine(&mut engine, 50.0, 50.0, sr, 1.5, false);
        let tail = rms(&out_l[8192..]);
        assert!(
            tail > 0.05,
            "overflow downshift muted the output (tail rms {tail:.4})"
        );
    }

    /// The production overlaps frames; without cross-frame COLA the boundaries
    /// go near-silent. Edge blocks must stay within a bounded ratio of the
    /// interior median.
    #[test]
    fn frame_boundaries_stay_continuous() {
        let sr = 44100.0;
        for shift in [12.0_f32, -12.0] {
            let mut engine = KneadEngine::new(sr);
            engine.set_shift_semitones(shift);
            let (out_l, _) = run_engine(&mut engine, 220.0, 220.0, sr, 1.5, false);

            let block = 512usize;
            let mut edge_min = f32::MAX;
            let mut interior = Vec::new();
            let mut start = 12288usize;
            while start + block < out_l.len() {
                let rel = start % 2048;
                let v = rms(&out_l[start..start + block]);
                if rel <= 256 || rel >= 1792 {
                    edge_min = edge_min.min(v);
                } else {
                    interior.push(v);
                }
                start += 256;
            }
            interior.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let med = interior[interior.len() / 2];
            assert!(
                edge_min >= 0.6 * med,
                "shift {shift:+.0}: frame-boundary dip {edge_min:.3} vs interior median {med:.3}"
            );

            // No near-silent run longer than one target period.
            let target = if shift > 0.0 { 440.0 } else { 110.0 };
            let bound = (sr / target) as usize + 16;
            let mut longest = 0usize;
            let mut run = 0usize;
            for &s in &out_l[8192..] {
                if s.abs() < 0.001 {
                    run += 1;
                    longest = longest.max(run);
                } else {
                    run = 0;
                }
            }
            assert!(
                longest <= bound,
                "shift {shift:+.0}: dropout run {longest} samples, bound {bound}"
            );
        }
    }

    /// Every frame must shift: no output window may be a bit-exact passthrough
    /// of the input, including bass upshifts where the target period leaves
    /// fewer than three analysis marks.
    #[test]
    fn upshift_bass_never_falls_back() {
        let sr = 48000.0;
        let total = (sr * 1.5) as usize;
        let input: Vec<f32> = (0..total).map(|n| pitched(50.0, sr, n)).collect();
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(18.0);

        let mut out = Vec::new();
        let mut n = 0usize;
        while n < total {
            let block = (total - n).min(128);
            let mut left: Vec<f32> = input[n..n + block].to_vec();
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
            n += block;
        }

        // Fallback frames pass the input through unprocessed (one frame of
        // engine latency): correlate each output window with the input.
        let latency = 2048isize;
        let mut passthrough = 0usize;
        let mut total_windows = 0usize;
        for s in (8192..out.len() - 2048).step_by(2048) {
            total_windows += 1;
            let mut best = 0.0_f32;
            for lag in -96isize..=96 {
                let base = s as isize - latency + lag;
                if base < 0 {
                    continue;
                }
                let (mut dot, mut eo, mut ei) = (0.0_f32, 0.0_f32, 0.0_f32);
                for i in 0..2048 {
                    let o = out[s + i];
                    let x = input[(base + i as isize) as usize];
                    dot += o * x;
                    eo += o * o;
                    ei += x * x;
                }
                best = best.max(dot / (eo.sqrt() * ei.sqrt()).max(1e-9));
            }
            if best > 0.95 {
                passthrough += 1;
            }
        }
        assert_eq!(
            passthrough, 0,
            "{passthrough}/{total_windows} windows fell back to unshifted passthrough (target 141 Hz)"
        );
    }

    /// Bypass must clear the continuity state so a stale held tail cannot
    /// replay pre-bypass audio at re-engage. After a silence bypass, everything
    /// before the first new production must be silent.
    #[test]
    fn reengage_after_bypass_has_no_ghost() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(12.0);
        let half = (sr * 0.5) as usize; // deliberately not frame-aligned
        let _ = run_engine(&mut engine, 220.0, 220.0, sr, 0.5, false);

        engine.set_shift_semitones(0.0);
        let mut n = half;
        while n < 2 * half {
            let block = (2 * half - n).min(128);
            let mut left = vec![0.0_f32; block];
            let mut right = vec![0.0_f32; block];
            engine.process_block(&mut left, &mut right);
            n += block;
        }

        engine.set_shift_semitones(12.0);
        let (out_l, _) = run_engine(&mut engine, 330.0, 330.0, sr, 4.0 * 2048.0 / sr, false);

        let ghost = rms(&out_l[..1792]);
        assert!(
            ghost < 0.01,
            "ghost audio at re-engage: rms {ghost:.3} in the pre-production region"
        );
        let resumed = rms(&out_l[2048 * 2..2048 * 3]);
        assert!(
            resumed > 0.1,
            "engine did not resume after re-engage (rms {resumed:.3})"
        );
    }

    /// Target periods beyond the scratch capacity must pass through instead of
    /// muting voiced frames.
    #[test]
    fn extreme_downshift_passthrough_not_mute() {
        let sr = 48000.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(-30.0);
        let (out_l, _) = run_engine(&mut engine, 50.0, 50.0, sr, 1.5, false);
        let tail = rms(&out_l[8192..]);
        assert!(
            tail > 0.05,
            "unshiftable downshift muted the output (tail rms {tail:.4})"
        );
    }

    /// Tremolo-enveloped pitched signal: keeps YIN voiced but defeats the
    /// natural periodicity that would fake a bit-exact self-correlation.
    fn tremolo(freq: f32, sample_rate: f32, n: usize) -> f32 {
        pitched(freq, sample_rate, n) * (0.5 + 0.5 * (TAU * 1.3 * n as f32 / sample_rate).sin())
    }

    /// Count bit-exact duplicated windows (max abs diff == 0, non-silent)
    /// between `out[a..a+lag]` and `out[a+lag..a+2*lag]`.
    fn count_dup_windows(out: &[f32], lag: usize) -> usize {
        let mut dups = 0usize;
        for a in (2048..out.len().saturating_sub(2 * lag)).step_by(8) {
            let w1 = &out[a..a + lag];
            let w2 = &out[a + lag..a + 2 * lag];
            let max_diff = w1
                .iter()
                .zip(w2)
                .map(|(x, y)| (x - y).abs())
                .fold(0.0_f32, f32::max);
            if max_diff == 0.0 && rms(w1) > 0.01 {
                dups += 1;
            }
        }
        dups
    }

    /// Re-engaging after a bypass must not duplicate the held tail. With
    /// exact per-frame body/hold tiling it is emitted exactly once: the first
    /// re-engage production covers body [0, F - t) and the next production
    /// leads with the margin — the held tail completed by the new frame's
    /// margin grains. The ring carries the shift->0 crossing flush backlog into
    /// the re-engage, so the jitter shows up as a constant output offset, not
    /// as a gap or a duplicated window.
    #[test]
    fn reengage_after_bypass_has_no_duplicated_window() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(12.0);

        // Drive tremolo'd 330 Hz in frame-aligned chunks so production
        // positions are exact: first shifted production lands at out[2048].
        let mut out = Vec::new();
        let mut n = 0usize;
        while n < 2048 * 10 {
            let block = (2048 * 10 - n).min(128);
            let mut left: Vec<f32> = (0..block).map(|i| tremolo(330.0, sr, n + i)).collect();
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
            n += block;
        }

        engine.set_shift_semitones(0.0);
        while n < 2048 * 15 {
            let block = (2048 * 15 - n).min(128);
            let mut left = vec![0.0_f32; block];
            let mut right = vec![0.0_f32; block];
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
            n += block;
        }

        engine.set_shift_semitones(12.0);
        // Exact per-frame tiling pin: with t_prev = 0 after the continuity
        // reset, the first re-engage production must emit the body only —
        // frame_len - t samples — not the full frame. The ring never empties
        // during this frame — the shift->0 crossing flush backlog covers it —
        // so the emission size measured via out_count is exact.
        let count_before = engine.out_count;
        while n < 2048 * 16 {
            let block = (2048 * 16 - n).min(128);
            let mut left: Vec<f32> = (0..block).map(|i| tremolo(330.0, sr, n + i)).collect();
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
            n += block;
        }
        let first_production = engine.out_count + 2048 - count_before;
        assert_eq!(
            first_production,
            2048 - 67,
            "first re-engage production emitted {first_production} samples, expected body-only 1981 (full-frame emission re-duplicates the held tail)"
        );
        while n < 2048 * 20 {
            let block = (2048 * 20 - n).min(128);
            let mut left: Vec<f32> = (0..block).map(|i| tremolo(330.0, sr, n + i)).collect();
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
            n += block;
        }

        // +12 st at 330 Hz -> 660 Hz target, t = ceil(44100 / 660) = 67.
        // The completed margin leads the SECOND re-engage production (the
        // margin loop runs before the body loop). Productions are written
        // as the input frame fills, before that sample is consumed, so the
        // second production lands one frame after the first frame fill, at
        // out[2048*17 - 1].
        let t = 67usize;
        let margin_start = 2048 * 17 - 1;
        let margin = &out[margin_start..margin_start + t];
        assert!(
            rms(margin) > 0.1,
            "margin after re-engage is empty: rms {:.3}",
            rms(margin)
        );

        // Note: correlation/bit-exact-window checks at lag ~= t are NOT
        // valid pins at +12 st — an octave upshift reuses each analysis
        // epoch for two synthesis centers, so the shifted render itself is
        // locally periodic at lag ~= t (measured corr 0.9996 between
        // adjacent 67-sample windows in steady state). The decisive pins
        // are the emission size above and the non-empty margin (the held tail
        // IS completed and emitted exactly once, by the next production's
        // margin).
    }

    /// The shifted-to-unshiftable transition must not drop the held tail (a
    /// content skip of up to one target period). The fallback flushes the held
    /// tail into the ring, so the crossing neither skips content nor duplicates
    /// it.
    #[test]
    fn shifted_to_unshiftable_flushes_held_tail() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(-12.0);
        let _ = run_engine(&mut engine, 50.0, 50.0, sr, 10.0 * 2048.0 / sr, false);
        let count_before = engine.out_count;

        // -30 st at 50 Hz -> 8.8 Hz target: below the 10 Hz scratch bound,
        // so frames go through the unshiftable fallback path.
        engine.set_shift_semitones(-30.0);
        let (out_l, _) = run_engine(&mut engine, 50.0, 50.0, sr, 5.0 * 2048.0 / sr, false);
        let count_after = engine.out_count;

        // The flushed held tail (t = ceil(44100 / 25) = 1764 samples of
        // shifted content) must be emitted, not dropped: ring depth grows
        // by the flush instead of the content vanishing.
        assert!(
            count_after >= count_before + 1500,
            "held tail dropped at the unshiftable crossing: out_count {count_before} -> {count_after}"
        );

        // No bit-exact duplicated window at the suspect lag (1764).
        assert_eq!(
            count_dup_windows(&out_l, 1764),
            0,
            "crossing duplicated the held tail"
        );

        // No zero/skip run inside the unshiftable section (past engine
        // latency): the flush keeps the stream continuous.
        let mut longest = 0usize;
        let mut run = 0usize;
        for &s in &out_l[2048..] {
            if s.abs() < 0.001 {
                run += 1;
                longest = longest.max(run);
            } else {
                run = 0;
            }
        }
        assert!(
            longest <= 100,
            "skip run of {longest} samples in the unshiftable section"
        );
    }

    /// Measure the engine's group delay directly, in samples.
    ///
    /// At zero shift `process_block` takes the `!needs_analysis` branch, which
    /// copies the accumulated input frame into the output ring verbatim — so the
    /// output is a *bit-exact* delayed copy of the input and the delay can be
    /// recovered exactly rather than estimated. Returns the unique `d` for which
    /// `out[n] == in[n - d]` holds bit-for-bit across a long window.
    fn measure_group_delay_for(mut engine: KneadEngine) -> usize {
        // Non-repeating input: a periodic signal would match at many lags.
        let total = 16384usize;
        let mut state = 0x2545_F491_4F6C_DD1Du64;
        let input: Vec<f32> = (0..total)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                ((state >> 40) as f32 / 8388608.0) - 1.0
            })
            .collect();

        engine.set_shift_semitones(0.0);
        let mut out = Vec::with_capacity(total);
        let mut n = 0usize;
        while n < total {
            let block = (total - n).min(128);
            let mut left: Vec<f32> = input[n..n + block].to_vec();
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
            n += block;
        }

        // Compare over a window well past any warm-up. Bit-exact, so a wrong lag
        // cannot accidentally satisfy it.
        let probe_start = 8192usize;
        let probe_len = 4096usize;
        let mut matches: Vec<usize> = Vec::new();
        for d in 0..4096usize {
            let ok = (0..probe_len).all(|i| {
                let src = probe_start + i - d;
                out[probe_start + i].to_bits() == input[src].to_bits()
            });
            if ok {
                matches.push(d);
            }
        }
        assert_eq!(
            matches.len(),
            1,
            "group delay must be unambiguous; bit-exact matches at lags {matches:?}"
        );
        matches[0]
    }

    fn measure_group_delay(sample_rate: f32) -> usize {
        measure_group_delay_for(KneadEngine::new(sample_rate))
    }

    #[test]
    fn staggered_phase_offsets_preserve_group_delay_and_pitch_shift() {
        let sr = 48_000.0;
        for slot in 0..16 {
            let offset = slot * 128;
            let engine = KneadEngine::with_phase_offset(sr, offset);
            assert_eq!(engine.latency_samples(), 2047);
            assert_eq!(
                measure_group_delay_for(engine),
                2047,
                "slot {slot} (offset {offset}) shifted group delay"
            );

            let mut shifted = KneadEngine::with_phase_offset(sr, offset);
            shifted.set_shift_semitones(6.0);
            let (out_l, _) = run_engine(&mut shifted, 220.0, 220.0, sr, 1.0, false);
            let f0 = median_tail_f0(&out_l, sr);
            let expected_f0 = 220.0 * 2.0_f32.powf(6.0 / 12.0);
            let err_cents = 1200.0 * (f0 / expected_f0).log2().abs();
            assert!(
                err_cents < 60.0,
                "slot {slot}: shifted f0 {f0:.1} Hz, expected ~{expected_f0:.1} Hz ({err_cents:.0} cents off)"
            );
        }
    }

    /// The latency the engine reports to plugin delay compensation must equal the
    /// delay it actually imposes.
    ///
    /// `process_block` accumulates a full `yin_cfg.frame_size` analysis frame
    /// before it emits anything, so every Knead track is pushed late by most of a
    /// frame — ~43 ms at 48 kHz. Reporting zero leaves three shipped vocal
    /// templates sitting audibly behind the mix with nothing compensating them.
    #[test]
    fn reported_latency_matches_measured_group_delay() {
        for sr in [44100.0_f32, 48000.0] {
            let measured = measure_group_delay(sr);
            let engine = KneadEngine::new(sr);
            let reported = engine.latency_samples() as usize;
            assert_eq!(
                reported, measured,
                "at {sr} Hz Knead reports {reported} samples of latency but imposes {measured}"
            );
        }
    }

    /// The reported latency must be the frame the engine actually buffers, not a
    /// constant that happens to match the default configuration. Anchoring it to
    /// `yin_cfg.frame_size` is what keeps the report honest if the frame changes.
    #[test]
    fn reported_latency_tracks_the_configured_analysis_frame() {
        let engine = KneadEngine::new(48000.0);
        let frame_size = engine.yin_cfg.frame_size;
        let reported = engine.latency_samples() as usize;
        assert!(
            reported < frame_size && reported + 16 > frame_size,
            "reported latency {reported} is not derived from the {frame_size}-sample analysis frame"
        );
    }

    /// Stereo integrity on the *unvoiced/unshiftable* passthrough.
    ///
    /// `shift_preserves_stereo_separation` guards the shifted path only — it
    /// drives +12 st voiced material, so it never reaches this branch.
    /// `shifted_to_unshiftable_flushes_held_tail` does reach the branch but
    /// binds `let (out_l, _)`, discarding the right channel at the binding
    /// site, so its assertions cannot observe a channel collapse. Line
    /// coverage counts the branch as covered either way, which is exactly why
    /// this needs its own guard: a passthrough that re-sourced the right
    /// output from the left input would collapse Knead to dual-mono on
    /// unvoiced material with the whole suite still green.
    ///
    /// -30 st at 50 Hz gives an 8.8 Hz target, below the scratch bound, so
    /// every frame takes the `!shifted` fallback. The right input is fed
    /// polarity-inverted: passed through independently the channels correlate
    /// ~ -1; sourced from the left they correlate +1.
    #[test]
    fn unshifted_passthrough_preserves_stereo_separation() {
        let sr = 44100.0;
        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(-30.0);
        let (out_l, out_r) = run_engine(&mut engine, 50.0, 50.0, sr, 1.0, true);

        let mut dot = 0.0f32;
        let mut e_l = 0.0f32;
        let mut e_r = 0.0f32;
        for i in SKIP..out_l.len() {
            dot += out_l[i] * out_r[i];
            e_l += out_l[i] * out_l[i];
            e_r += out_r[i] * out_r[i];
        }
        let corr = dot / (e_l.sqrt() * e_r.sqrt()).max(1e-9);
        assert!(
            corr < -0.9,
            "unvoiced passthrough collapsed stereo: L/R correlation {corr:.2}, expected ~ -1 for inverted right"
        );
    }

    /// The live path has no offline render plan, but it shares the PSOLA span
    /// with the committed render. Check that the same mixed source does not
    /// lose its unvoiced breath or let the last voiced tail run into silence.
    #[test]
    fn live_shift_preserves_unvoiced_breath_and_trailing_silence() {
        let sr = 44100.0;
        let note_len = 22050usize;
        let breath_len = 13230usize;
        let total = note_len + breath_len + 8820;
        let mut input = Vec::with_capacity(total);
        input.extend((0..note_len).map(|i| pitched(220.0, sr, i)));
        let mut state = 0x9154_0061_u32;
        input.extend((0..breath_len).map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((state >> 8) as f32 / 16_777_216.0 - 0.5) * 0.22
        }));
        input.resize(total, 0.0);

        let mut engine = KneadEngine::new(sr);
        engine.set_shift_semitones(6.0);
        engine.set_retune_speed_ms(0.0);
        engine.set_formant_preserve(true);
        let mut out = Vec::with_capacity(total);
        for block in input.chunks(128) {
            let mut left = block.to_vec();
            let mut right = left.clone();
            engine.process_block(&mut left, &mut right);
            out.extend_from_slice(&left);
        }

        let latency = engine.latency_samples() as usize;
        let note_f0 = estimate_f0(&out[latency + 8192..latency + 12288], sr)
            .expect("the live shift must leave a shifted note in its output");
        let expected = 220.0 * 2.0_f32.powf(6.0 / 12.0);
        let cents_off = 1200.0 * (note_f0 / expected).log2().abs();
        assert!(
            cents_off < 60.0,
            "live shift f0 {note_f0:.1} Hz, expected {expected:.1} Hz ({cents_off:.0} cents off)"
        );

        let breath_start = note_len + 8192;
        let breath = &input[breath_start..breath_start + 4096];
        assert!(
            rms(breath) > 0.02,
            "the breath fixture must carry audible unvoiced energy"
        );
        let mut best = 0.0_f32;
        for lag in latency.saturating_sub(512)..=latency + 512 {
            let start = breath_start + lag;
            let Some(candidate) = out.get(start..start + breath.len()) else {
                continue;
            };
            let mut dot = 0.0_f32;
            let mut out_energy = 0.0_f32;
            let mut input_energy = 0.0_f32;
            for (&actual, &expected) in candidate.iter().zip(breath) {
                dot += actual * expected;
                out_energy += actual * actual;
                input_energy += expected * expected;
            }
            best = best.max(dot / (out_energy * input_energy).sqrt().max(1e-12));
        }
        assert!(
            best > 0.9,
            "live shift did not preserve the unvoiced breath: best source correlation {best:.3}"
        );
        assert!(
            rms(&out[total - 4096..]) < 0.005,
            "the live shift let a tail sound in trailing silence: rms {:.4}",
            rms(&out[total - 4096..])
        );
    }
}
