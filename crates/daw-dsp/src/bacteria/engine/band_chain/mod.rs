use super::super::chorus::ChorusFlanger;
use super::super::chorus::Phaser;
use super::super::convolution::ConvolutionProcessor;
use super::super::distortion::DistortionProcessor;
use super::super::filter::SvfFilter;
use super::super::granular::GranularProcessor;
use super::super::hilbert::HilbertShifter;
use super::super::lofi::LofiProcessor;
use super::super::params::SmoothedParam;
use super::super::stft::StftProcessor;
use super::alignment::AlignmentDelay;
use super::alignment::ALIGNMENT_RING_LEN;
use super::modulation::BandModOffsets;
use crate::primitives::db_to_linear;
use crate::primitives::oversample::OversamplingChain;

#[cfg(test)]
mod tests;

/// Per-band processing chain with all effect modules.
pub(super) struct BandChain {
    // DSP processors
    distortion: DistortionProcessor,
    filter_l: SvfFilter,
    filter_r: SvfFilter,
    chorus: ChorusFlanger,
    phaser: Phaser,
    granular_l: GranularProcessor,
    granular_r: GranularProcessor,
    stft_l: StftProcessor,
    stft_r: StftProcessor,
    hilbert_l: HilbertShifter,
    hilbert_r: HilbertShifter,
    lofi: LofiProcessor,
    convolution: ConvolutionProcessor,
    oversampler_l: OversamplingChain,
    oversampler_r: OversamplingChain,
    /// Pads this band out to the delay of the slowest band in the sum.
    pub(super) alignment: AlignmentDelay,

    // Enable flags
    distortion_enabled: bool,
    filter_enabled: bool,
    granular_enabled: bool,
    spectral_enabled: bool,
    freq_shift_enabled: bool,
    chorus_enabled: bool,
    phaser_enabled: bool,
    lofi_enabled: bool,
    convolution_enabled: bool,

    // Band controls
    gain: SmoothedParam,
    pub(super) solo: bool,
    pub(super) mute: bool,
    pub(super) enabled: bool,
    oversampling_factor: usize,

    // Metering
    pub(super) peak_level: f32,
    meter_decay: f32,
}

impl BandChain {
    pub(super) fn new(sample_rate: f32, band_index: usize) -> Self {
        const QUANTUM_FRAMES: usize = 128;
        const HOP_QUANTA: usize = 4;
        let left_offset = ((band_index * 2) % HOP_QUANTA) * QUANTUM_FRAMES;
        let right_offset = ((band_index * 2 + 1) % HOP_QUANTA) * QUANTUM_FRAMES;
        Self {
            distortion: DistortionProcessor::with_band_index(band_index),
            filter_l: SvfFilter::new(sample_rate),
            filter_r: SvfFilter::new(sample_rate),
            chorus: ChorusFlanger::new(sample_rate),
            phaser: Phaser::new(sample_rate),
            granular_l: GranularProcessor::new(sample_rate),
            granular_r: GranularProcessor::new(sample_rate),
            stft_l: StftProcessor::with_hop_phase_offset(2048, left_offset),
            stft_r: StftProcessor::with_hop_phase_offset(2048, right_offset),
            hilbert_l: HilbertShifter::new(sample_rate),
            hilbert_r: HilbertShifter::new(sample_rate),
            lofi: LofiProcessor::new(),
            convolution: ConvolutionProcessor::new(sample_rate),
            oversampler_l: OversamplingChain::new(1),
            oversampler_r: OversamplingChain::new(1),
            distortion_enabled: false,
            filter_enabled: false,
            granular_enabled: false,
            spectral_enabled: false,
            freq_shift_enabled: false,
            chorus_enabled: false,
            phaser_enabled: false,
            lofi_enabled: false,
            convolution_enabled: false,
            gain: SmoothedParam::new(1.0, 5.0, sample_rate),
            solo: false,
            mute: false,
            enabled: true,
            oversampling_factor: 1,
            alignment: AlignmentDelay::new(ALIGNMENT_RING_LEN),
            peak_level: 0.0,
            meter_decay: (-1.0 / (0.1 * sample_rate)).exp(),
        }
    }

    pub(super) fn set_param(&mut self, name: &str, value: f32) {
        match name {
            "enabled" => self.enabled = value > 0.5,
            "solo" => self.solo = value > 0.5,
            "mute" => self.mute = value > 0.5,
            "gain" => self.gain.set_target(db_to_linear(value)),
            "distortionEnabled" => self.distortion_enabled = value > 0.5,
            "filterEnabled" => self.filter_enabled = value > 0.5,
            "granularEnabled" => self.granular_enabled = value > 0.5,
            "spectralEnabled" => {
                let next = value > 0.5;
                // Switching the stage off strands up to a whole analysis
                // window in the overlap-add buffer, which flushes out over
                // whatever the band is playing the moment the stage comes
                // back. Same argument, and the same treatment, as leaving the
                // Smudge distortion mode in `DistortionProcessor::set_param`.
                //
                // Drained here at control rate rather than by clocking silence
                // through on the audio thread the way the frequency shifter is:
                // this stage runs an FFT every hop, so feeding a switched-off
                // one would cost a transform per hop to keep an empty buffer
                // empty. The shifter has no such choice — its all-pass network
                // is recursive and never drains on its own.
                if next != self.spectral_enabled && !next {
                    self.stft_l.reset();
                    self.stft_r.reset();
                }
                self.spectral_enabled = next;
            }
            "freqShiftEnabled" => self.freq_shift_enabled = value > 0.5,
            "chorusEnabled" => self.chorus_enabled = value > 0.5,
            "phaserEnabled" => self.phaser_enabled = value > 0.5,
            "lofiEnabled" => self.lofi_enabled = value > 0.5,
            "convolutionEnabled" => self.convolution_enabled = value > 0.5,
            "oversampling" => {
                let factor = (value as usize).clamp(1, 8);
                if factor != self.oversampling_factor {
                    self.oversampling_factor = factor;
                    self.oversampler_l = OversamplingChain::new(factor);
                    self.oversampler_r = OversamplingChain::new(factor);
                }
            }
            _ => {
                // Delegate to all sub-processors
                self.distortion.set_param(name, value);
                self.filter_l.set_param(name, value);
                self.filter_r.set_param(name, value);
                self.chorus.set_param(name, value);
                self.phaser.set_param(name, value);
                self.granular_l.set_param(name, value);
                self.granular_r.set_param(name, value);
                self.stft_l.set_param(name, value);
                self.stft_r.set_param(name, value);
                self.hilbert_l.set_param(name, value);
                self.hilbert_r.set_param(name, value);
                self.lofi.set_param(name, value);
                self.convolution.set_param(name, value);
            }
        }
    }

    /// Group delay this band contributes, in base-rate samples.
    ///
    /// Derived from the configured oversampling factor, deliberately NOT from
    /// the live `distortion_enabled` / `enabled` / `mute` flags. Those toggle
    /// during performance, and renegotiating host PDC on every toggle is worse
    /// than reporting a stable worst case. Over-reporting is the safe
    /// direction; under-reporting slides the track early against everything
    /// else.
    ///
    /// Both channel chains always share a factor (`set_param` sets them
    /// together), so the left one speaks for the band.
    ///
    /// The distortion stage's own delay rides on the same reasoning: it comes
    /// from the configured *mode*, which is a setup choice like the factor, not
    /// a performance toggle like `distortionEnabled`.
    ///
    /// The lo-fi codec's framed transform is the third contributor. It sits
    /// outside the oversampled loop, so its frame is base-rate samples already,
    /// and it is gated on `codecArtifact` rather than on `lofiEnabled` for the
    /// same reason the distortion stage reads its mode and not its enable flag.
    ///
    /// The spectral blur/freeze window is the fourth, and it is the one
    /// contributor that does follow an enable flag — see
    /// [`Self::spectral_latency_samples`] for why it has to.
    pub(super) fn latency_samples(&self) -> f32 {
        self.oversampler_l.latency_samples()
            + self.distortion_latency_samples()
            + self.lofi.latency_samples()
            + self.spectral_latency_samples()
    }

    /// The spectral blur/freeze stage's group delay, in base-rate samples.
    ///
    /// A whole `StftProcessor` window — exact rather than estimated, and now
    /// the delay the stage really delivers at every `spectralMix` value since
    /// the processor holds its dry tap back to match (see
    /// `StftProcessor::process_sample`). It sits outside the oversampled loop,
    /// so its window is already base-rate samples.
    ///
    /// Read from `spectralEnabled`, unlike the distortion stage's own window,
    /// which is deliberately read from the configured mode so the report
    /// survives a performance toggle. The stage has no configured-but-idle
    /// state to read instead: `spectralEnabled` is its only gate, and the
    /// alternative — reporting the window unconditionally — would hand every
    /// Bacteria instance 2048 samples of host latency in its shipped default
    /// state, where the stage is switched off and delays nothing. The lo-fi
    /// codec already sets this precedent from the other direction: it is gated
    /// on `codecArtifact`, and `reported_latency_includes_the_lofi_codec_frame`
    /// pins the renegotiation that gating causes.
    fn spectral_latency_samples(&self) -> f32 {
        if self.spectral_enabled {
            return self.stft_l.latency_samples() as f32;
        }
        0.0
    }

    /// The distortion stage's group delay, converted to base-rate samples.
    ///
    /// Smudge's overlap-add window sits *inside* the oversampled loop, so its
    /// 2048 samples are 2048 samples of the oversampled stream — 256 base-rate
    /// samples at 8x. Every other mode contributes zero.
    fn distortion_latency_samples(&self) -> f32 {
        // Ask the chain what rate it is *actually* running at, not what was
        // requested. `oversampling_factor` is the raw parameter, clamped to
        // 1..=8 and nothing else, while `OversamplingChain` snaps it to a power
        // of two — 3 becomes 2, and 5/6/7 become 4 — because it is a cascade of
        // 2x stages and an odd factor would emit a slice no stage can decimate.
        //
        // Dividing by the requested value therefore reports a delay the band
        // does not deliver: at a requested 3 the window is 2048/3 ≈ 683 samples
        // on paper and 1024 in fact. A host trusting that number shifts the band
        // by the difference permanently, and the internal cross-band alignment
        // reads the same wrong figure, so the bands comb against each other
        // rather than merely arriving late.
        //
        // Harmless before this branch only because `oversampling_factor` was a
        // `> 1` boolean gate and never a divisor.
        self.distortion.latency_samples() / self.oversampler_l.factor() as f32
    }

    /// Group delay the band's own processing imposes *right now*.
    ///
    /// Unlike [`Self::latency_samples`] this does follow `distortion_enabled`:
    /// the oversampler only sits in the path when the distortion stage runs,
    /// so a band carrying a factor with distortion switched off delays
    /// nothing. The compensation has to close the real gap, not the reported
    /// one — and because it makes up the difference either way, the band's
    /// total delay stays put across a distortion toggle, which is what lets
    /// `latency_samples` keep reporting a flag-independent number honestly.
    ///
    /// Smudge's window is in the path on exactly the same condition — it is a
    /// distortion mode — so it is gated the same way.
    ///
    /// The lo-fi codec is an independent stage with its own enable flag, so it
    /// is added on its own condition rather than under the distortion one. The
    /// spectral window is the same shape, and because
    /// [`Self::spectral_latency_samples`] already follows `spectralEnabled`
    /// the two figures agree on it — that band's deficit for the spectral term
    /// is always zero, which is exactly what makes the flag-gated report
    /// honest.
    pub(super) fn engaged_latency_samples(&self) -> f32 {
        let mut engaged = self.spectral_latency_samples();
        if self.lofi_enabled {
            engaged += self.lofi.latency_samples();
        }

        if !self.distortion_enabled {
            return engaged;
        }

        engaged += self.distortion_latency_samples();
        if self.oversampling_factor > 1 {
            engaged += self.oversampler_l.latency_samples();
        }
        engaged
    }

    /// Delay this band's output until it presents `target` base-rate samples,
    /// and answer with the delay it will now actually present.
    ///
    /// Called whenever a parameter could have moved any band's latency. The
    /// deficit rounds to whole samples, leaving the irreducible fractional
    /// skew described on [`AlignmentDelay`] — worst case 0.75 samples,
    /// between a band on 4x (9.75, padded to 11.75) and one on 1x (padded to
    /// 11.0), when some band holds the 8x target of 11.375.
    ///
    /// `contributing` is what makes the deficit the right subtrahend. A band
    /// the routing skips this sample runs none of its stages — it only clocks
    /// the ring, through [`Self::pass_through_sample`] or [`Self::skip_sample`]
    /// — so its engaged delay is not in the path and subtracting it would leave
    /// the band delivering `target - engaged` while every consumer of the
    /// number believes `target`. Under `Serial` that consumer is the next link
    /// in the chain and the host's own compensation.
    ///
    /// The answer is the delay *after* rounding and after `set_delay`'s clamp
    /// to the ring, not the float target, so a caller summing these gets what
    /// the cascade delivers rather than what it was asked for.
    pub(super) fn set_alignment_target(&mut self, target: f32, contributing: bool) -> f32 {
        let engaged = if contributing {
            self.engaged_latency_samples()
        } else {
            0.0
        };
        let deficit = target - engaged;
        if deficit <= 0.0 {
            self.alignment.set_delay(0);
            return engaged;
        }
        self.alignment.set_delay(deficit.round() as usize);
        engaged + self.alignment.delay as f32
    }

    /// Advance the alignment ring by one silent frame for a band that
    /// produced no output this sample.
    ///
    /// A band the caller skips — solo, or a routing mode that does not use it
    /// — must keep its ring moving. A frozen ring replays whatever was in
    /// flight at the moment it was skipped, the instant the band comes back.
    ///
    /// The frequency shifter is on the same rule and is not self-draining: its
    /// all-pass network holds a ~5500-sample memory, so a frozen one flushes a
    /// full-scale burst on re-entry. See [`HilbertShifter::bypass`].
    pub(super) fn skip_sample(&mut self) {
        self.convolution.suspend_spring();
        self.alignment.process(0.0, 0.0);
        self.hilbert_l.bypass();
        self.hilbert_r.bypass();
        self.decay_meter();
    }

    /// Clock the band's delay line with audio that is passing *around* its
    /// processing rather than through it.
    ///
    /// `Serial` routing chains the bands, so a band the caller skips cannot
    /// simply contribute nothing the way it does under a sum — the signal has
    /// to reach the next link. Running it through the alignment ring anyway is
    /// what keeps the chain's total delay, and therefore the number the host
    /// was given, from moving when a band is soloed or muted mid-performance.
    ///
    /// The ring alone only carries that whole delay because
    /// [`Self::set_alignment_target`] is told this band is not contributing and
    /// programs it to the full target rather than to a deficit against stages
    /// that are not running. Programmed as a deficit, muting a band holding a
    /// spectral window would have shortened the chain by that window while the
    /// report stood still.
    pub(super) fn pass_through_sample(&mut self, left: f32, right: f32) -> (f32, f32) {
        self.convolution.suspend_spring();
        self.hilbert_l.bypass();
        self.hilbert_r.bypass();
        self.decay_meter();
        self.alignment.process(left, right)
    }

    /// Whether this band contributes its own processing this sample.
    pub(super) fn contributes(&self, any_solo: bool) -> bool {
        self.enabled && !self.mute && (!any_solo || self.solo)
    }

    /// Let the peak meter fall for a sample this band did not produce.
    ///
    /// The band's true level while it is skipped is zero, and the meter has to
    /// say so or the UI leaves a bar standing at whatever the band was doing
    /// when it was soloed away, muted, or dropped by `bandCount`. Released
    /// through the same one-pole ballistic `process_sample` uses on the way
    /// down, so a skipped band's meter falls at the rate every other meter
    /// falls instead of snapping.
    fn decay_meter(&mut self) {
        self.peak_level *= self.meter_decay;
    }

    /// Drop the band's in-flight alignment audio.
    ///
    /// For a band dropping out of the sum entirely (`bandCount` shrinking),
    /// which stops even `skip_sample` from reaching it. Its ring would
    /// otherwise sit frozen on real audio and flush it the moment the count
    /// grows back over this index.
    pub(super) fn clear_alignment(&mut self) {
        self.convolution.suspend_spring();
        self.alignment.reset();
        self.hilbert_l.reset();
        self.hilbert_r.reset();
        self.peak_level = 0.0;
    }

    /// Drop every stage's in-flight audio.
    ///
    /// Engine-level events that must leave the band silent regardless of what
    /// it was doing — an engine rebuild, a program change — call this so no
    /// stage hands the next block a tail from the previous one. Every member
    /// that remembers a sample is cleared: the oversampler's halfband history,
    /// each effect's delay or transform buffer, the alignment ring, and the
    /// peak meter. Enable flags, levels and the smoother *targets* are
    /// configuration, not signal memory, and survive; the smoother's current
    /// value glides to its target in its usual few milliseconds.
    pub(super) fn reset(&mut self) {
        self.distortion.reset();
        self.filter_l.reset();
        self.filter_r.reset();
        self.chorus.reset();
        self.phaser.reset();
        self.granular_l.reset();
        self.granular_r.reset();
        self.stft_l.reset();
        self.stft_r.reset();
        self.hilbert_l.reset();
        self.hilbert_r.reset();
        self.lofi.reset();
        self.convolution.reset();
        self.oversampler_l.reset();
        self.oversampler_r.reset();
        self.alignment.reset();
        self.peak_level = 0.0;
    }

    pub(super) fn process_sample(
        &mut self,
        left: f32,
        right: f32,
        offsets: BandModOffsets,
    ) -> (f32, f32) {
        if !self.enabled || self.mute {
            // Same reasoning as `skip_sample`: silence still has to flow
            // through the ring or an unmute flushes out pre-mute audio.
            self.skip_sample();
            return (0.0, 0.0);
        }

        // Modulation reaches the chain's stages before they run: the offsets
        // live exactly one sample and never accumulate into the stored knob
        // values (#2389).
        self.distortion.set_drive_offset(offsets.drive);
        self.filter_l.set_cutoff_offset(offsets.filter_cutoff);
        self.filter_r.set_cutoff_offset(offsets.filter_cutoff);

        let mut l = left;
        let mut r = right;

        // Distortion with optional oversampling
        if self.distortion_enabled {
            if self.oversampling_factor > 1 {
                // Upsample → process → downsample
                let mut processed_l = [0.0_f32; 8];
                let up_l_len = {
                    let up_l = self.oversampler_l.upsample(l);
                    for (i, &s) in up_l.iter().enumerate() {
                        processed_l[i] = self.distortion.process_sample(s, 0);
                    }
                    up_l.len()
                };
                l = self.oversampler_l.downsample(&processed_l[..up_l_len]);

                let mut processed_r = [0.0_f32; 8];
                let up_r_len = {
                    let up_r = self.oversampler_r.upsample(r);
                    for (i, &s) in up_r.iter().enumerate() {
                        processed_r[i] = self.distortion.process_sample(s, 1);
                    }
                    up_r.len()
                };
                r = self.oversampler_r.downsample(&processed_r[..up_r_len]);
            } else {
                l = self.distortion.process_sample(l, 0);
                r = self.distortion.process_sample(r, 1);
            }
        }

        // Filter
        if self.filter_enabled {
            l = self.filter_l.process_sample(l);
            r = self.filter_r.process_sample(r);
        }

        // Chorus/Flanger
        if self.chorus_enabled {
            let (cl, cr) = self.chorus.process_stereo(l, r);
            l = cl;
            r = cr;
        }

        // Phaser
        if self.phaser_enabled {
            let (pl, pr) = self.phaser.process_stereo(l, r);
            l = pl;
            r = pr;
        }

        // Granular
        if self.granular_enabled {
            l = self.granular_l.process_sample(l);
            r = self.granular_r.process_sample(r);
        }

        // Spectral (STFT-based blur/freeze)
        if self.spectral_enabled {
            l = self.stft_l.process_sample(l);
            r = self.stft_r.process_sample(r);
        }

        // Frequency shifter (Hilbert transform)
        if self.freq_shift_enabled {
            l = self.hilbert_l.process_sample(l);
            r = self.hilbert_r.process_sample(r);
        } else {
            // Switching the stage off has to empty it, not pause it — see
            // `skip_sample`.
            self.hilbert_l.bypass();
            self.hilbert_r.bypass();
        }

        // Lo-Fi / Codec
        if self.lofi_enabled {
            let (ll, lr) = self.lofi.process_stereo(l, r);
            l = ll;
            r = lr;
        }

        // Convolution body
        if self.convolution_enabled {
            let (cl, cr) = self.convolution.process_stereo(l, r);
            l = cl;
            r = cr;
        } else {
            self.convolution.suspend_spring();
        }

        // Apply band gain — `offsets.gain` (linear) arrives from the modulation matrix
        let g = (self.gain.next_value() + offsets.gain).max(0.0);
        l *= g;
        r *= g;

        // Pad out to the slowest band's delay. Bands are summed, so a band
        // that oversamples and a band that does not would otherwise arrive at
        // the sum up to 11.375 samples apart and comb at their shared
        // crossover.
        let (aligned_l, aligned_r) = self.alignment.process(l, r);
        l = aligned_l;
        r = aligned_r;

        // Update peak meter
        let peak = l.abs().max(r.abs());
        if peak > self.peak_level {
            self.peak_level = peak;
        } else {
            self.peak_level *= self.meter_decay;
        }

        (l, r)
    }
}
