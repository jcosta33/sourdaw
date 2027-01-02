use super::super::humanize::NoteHumanization;
use super::super::mic::MAX_MIC_POSITIONS;
use super::super::types::*;
use super::super::zone::SamplePool;
use super::crossfade_rate_for;
use super::AdsrEnvelope;
use super::LevainVoice;
use super::NoteOnEvent;
use super::NoteZones;
use super::OnePoleSmoother;
use super::SamplePlayback;
use super::VibratoProjection;
use crate::primitives::db_to_linear;

impl LevainVoice {
    pub fn new(sample_rate: f32) -> Self {
        let energy_decay = (-1.0 / (0.022675 * sample_rate)).exp();
        Self {
            active: false,
            note: 0,
            channel: 0,
            generation: 0,
            release_start_sample: 0,
            held: false,
            velocity: 0,
            age: 0,
            energy: 0.0,
            energy_decay,
            playback: std::array::from_fn(|_| SamplePlayback::new()),
            crossfade_playback: std::array::from_fn(|_| SamplePlayback::new()),
            crossfade_amount: 0.0,
            crossfade_rate: 0.0,
            crossfading: false,
            steal_crossfading: false,
            legato_transition_crossfading: false,
            legato_transition_amount: [0.0; MAX_MIC_POSITIONS],
            legato_transition_rate: [0.0; MAX_MIC_POSITIONS],
            legato_transition_active: [false; MAX_MIC_POSITIONS],
            layer_secondary: std::array::from_fn(|_| SamplePlayback::new()),
            layer_crossfade_playback: std::array::from_fn(|_| SamplePlayback::new()),
            layer_crossfade_gain_primary: [1.0; MAX_MIC_POSITIONS],
            layer_crossfade_gain_secondary: [0.0; MAX_MIC_POSITIONS],
            layer_attached: [false; MAX_MIC_POSITIONS],
            layer_active: false,
            layer_gain_primary: [1.0; MAX_MIC_POSITIONS],
            layer_gain_secondary: [0.0; MAX_MIC_POSITIONS],
            layer_primary_center: [0.0; MAX_MIC_POSITIONS],
            layer_secondary_center: [0.0; MAX_MIC_POSITIONS],
            amp_env: AdsrEnvelope::new(sample_rate),
            amp_env_patch: AdsrParams::default(),
            envelope_scaling: EnvelopeScaling::IDENTITY,
            gain: OnePoleSmoother::new(1.0, 0.01, sample_rate),
            articulation: 0,
            zone_id: 0,
            mic_count: 0,
            lead_mic: 0,
            samples_since_on: 0,
            vibrato_phase: 0.0,
            vibrato_rate_scale: 1.0,
            vibrato_depth_scale: 1.0,
            vibrato_projection: VibratoProjection::default(),
            humanize_tune_semitones: 0.0,
            pending_samples: 0,
            realism_attack_pending: false,
            expr_bend_semitones: 0.0,
            expr_pressure: 0.0,
            expr_slide: 0.0,
            base_gain: 1.0,
            tilt_lp: [(0.0, 0.0); MAX_MIC_POSITIONS],
            tilt_coeff: 1.0 - (-std::f32::consts::TAU * 1200.0 / sample_rate.max(1.0)).exp(),
            sample_rate,
        }
    }

    /// Trigger this voice with a note's zone on every loaded mic position.
    /// Resolves end=0 to actual sample length.
    pub fn trigger(
        &mut self,
        event: NoteOnEvent,
        zones: &NoteZones,
        articulation: ArticulationId,
        gain: f32,
        pool: &SamplePool,
    ) {
        let NoteOnEvent {
            note,
            channel,
            velocity,
        } = event;
        // Replacing an unheard incoming attack must not cut the earlier
        // recording whose de-click fade still occupies the outgoing streams.
        let keep_stolen_tail = self.steal_crossfading && self.delayed_attack_is_pending();
        self.cancel_pending_attack();
        self.legato_transition_crossfading = false;
        self.legato_transition_amount = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_rate = [0.0; MAX_MIC_POSITIONS];
        self.legato_transition_active = [false; MAX_MIC_POSITIONS];
        let was_sounding = self.active
            && self.any_primary_active()
            && (self.amp_env.current_level() * self.gain.current > 1e-4);

        if was_sounding {
            // Declick fade when stealing a sounding voice:
            // Move previous playback streams to the crossfade slots with their
            // effective gain, and fade them out over 1 ms so the transition
            // does not click.
            let old_gain_factor = self.amp_env.current_level() * self.gain.current;
            for (outgoing, sounding) in self.crossfade_playback.iter_mut().zip(&self.playback) {
                *outgoing = sounding.clone();
                outgoing.gain = sounding.gain * old_gain_factor;
            }
            self.crossfade_amount = 0.0;
            self.crossfade_rate = crossfade_rate_for(0.001, self.sample_rate);
            self.crossfading = true;
            self.steal_crossfading = true;
        } else if !keep_stolen_tail {
            self.crossfading = false;
            self.steal_crossfading = false;
            self.crossfade_amount = 0.0;
            for outgoing in self.crossfade_playback.iter_mut() {
                outgoing.active = false;
            }
        }

        let lead = zones.lead();
        self.active = true;
        self.note = note;
        self.channel = channel;
        self.generation = 0;
        self.release_start_sample = 0;
        self.held = true;
        self.velocity = velocity;
        self.age = 0;
        self.energy = 0.0;
        self.articulation = articulation;
        self.zone_id = lead.id;
        self.mic_count = zones.mic_count();
        self.lead_mic = zones.lead_mic;
        self.samples_since_on = 0;

        for (mic, playback) in self.playback.iter_mut().enumerate() {
            match zones.zone(mic) {
                Some(zone) => playback.configure_with_pool(
                    &zone.sample,
                    note,
                    db_to_linear(zone.gain_db),
                    pool,
                    self.sample_rate,
                ),
                None => playback.active = false,
            }
        }
        self.clear_dynamic_layer();
        self.clear_layer_crossfade();

        self.amp_env_patch = lead.amp_env;
        self.amp_env
            .configure(&self.envelope_scaling.apply(&lead.amp_env));
        self.amp_env.trigger();
        // A fresh note starts from neutral expression; the controller's opening
        // bend/pressure/timbre arrives as its own expression message.
        self.expr_bend_semitones = 0.0;
        self.expr_pressure = 0.0;
        self.expr_slide = 0.0;
        self.tilt_lp = [(0.0, 0.0); MAX_MIC_POSITIONS];
        self.base_gain = gain;
        self.gain.snap(gain);
    }

    /// Apply the per-note humanization the engine generated for this
    /// trigger. Every field the `Humanize` knob scales is consumed here or at
    /// the engine's gain/vibrato-phase sites: the timing offset holds the
    /// voice silent, the tuning offset rides the pitch-modulation slot, the
    /// vibrato depth scale narrows or widens this player's vibrato, and the
    /// start offset skips a few frames into the lead recording so round-robin
    /// repeats don't re-attack on the identical waveform frame. Other mic
    /// positions skip the same recorded time at their own decoded rates.
    pub fn apply_note_humanization(
        &mut self,
        humanize: &NoteHumanization,
        sample_rate: f32,
        pool: &SamplePool,
    ) {
        self.pending_samples = if humanize.timing_offset > 0.0 && sample_rate > 0.0 {
            (humanize.timing_offset * sample_rate).round() as u32
        } else {
            0
        };
        self.humanize_tune_semitones = humanize.tuning_cents / 100.0;
        self.vibrato_depth_scale = humanize.vibrato_depth_scale;
        // The generated offset is in lead-source frames, preserving the
        // single-mic law. Convert that one elapsed time for each decoded mic
        // rate; pitch modulation must not affect a recording-time offset.
        let lead_rate = pool
            .get(self.playback[self.lead_mic].sample_id)
            .map_or(sample_rate, |sample| sample.sample_rate);
        for playback in self.playback.iter_mut() {
            if !playback.active {
                continue;
            }
            let source_rate = pool
                .get(playback.sample_id)
                .map_or(sample_rate, |sample| sample.sample_rate);
            playback.position +=
                f64::from(humanize.start_offset) * f64::from(source_rate) / f64::from(lead_rate);
        }
    }

    /// Hold this voice's attack a further `samples` past whatever delay its
    /// humanization already set, so an ensemble onset offset and a humanize
    /// offset add rather than replace one another.
    pub fn delay_onset(&mut self, samples: u32) {
        self.pending_samples = self.pending_samples.saturating_add(samples);
    }

    pub fn cancel_pending_attack(&mut self) {
        self.pending_samples = 0;
        self.realism_attack_pending = false;
    }

    pub fn defer_realism_attack(&mut self) {
        self.realism_attack_pending = true;
    }

    pub fn take_realism_attack(&mut self) -> bool {
        if !self.active || !self.held || self.pending_samples > 0 || !self.realism_attack_pending {
            return false;
        }
        self.realism_attack_pending = false;
        true
    }

    pub fn attack_is_pending(&self) -> bool {
        self.pending_samples > 0 || self.realism_attack_pending
    }

    /// A queued zero-delay realism callback can still join a queued slur.
    /// Once a delay has drained its last silent frame, the callback remains
    /// pending until the incoming sample actually starts on the next tick.
    pub fn delayed_attack_is_pending(&self) -> bool {
        self.pending_samples > 0 || (self.realism_attack_pending && self.samples_since_on > 0)
    }

    pub fn is_sounding(&self) -> bool {
        self.active && ((self.pending_samples == 0 && self.amp_env.is_active()) || self.crossfading)
    }

    /// Point this voice at a new Attack/Release macro scaling. A sounding voice
    /// re-derives its envelope from the zone's own ADSR immediately, so a
    /// player dragging Release over a held chord hears it on that chord rather
    /// than on the next one. Stage and level are untouched — only the rates.
    pub fn set_envelope_scaling(&mut self, scaling: EnvelopeScaling) {
        self.envelope_scaling = scaling;
        if self.active {
            self.amp_env.configure(&scaling.apply(&self.amp_env_patch));
        }
    }

    /// Apply MPE per-note expression to this sounding voice (audit MD-2).
    ///
    /// `bend_semitones` is summed into the per-block pitch modulation alongside
    /// vibrato, `pressure` (0..1) scales the voice gain above the trigger gain,
    /// and `slide` (-1..1, 0 neutral) tilts the voice's spectrum. Stores only —
    /// no allocation — so it is safe on the audio thread's message drain.
    pub fn set_expression(&mut self, bend_semitones: f32, pressure: f32, slide: f32) {
        self.expr_bend_semitones = bend_semitones.clamp(-96.0, 96.0);
        self.expr_pressure = pressure.clamp(0.0, 1.0);
        self.expr_slide = slide.clamp(-1.0, 1.0);
        self.gain
            .set_target(self.base_gain * (1.0 + self.expr_pressure));
    }

    /// Start releasing this voice. The tail keeps sounding, but the voice is no
    /// longer held, so per-note expression stops addressing it (audit MD-2).
    ///
    /// Every stream leaves its sustain loop here: with no recorded release
    /// sample to hand over to, the modelled release is the recording's own
    /// remaining tail under the release envelope, which is only reachable once
    /// the loop stops holding the playhead back. See `SamplePlayback::exit_loop`.
    pub fn release(&mut self) {
        let attack_is_pending = self.attack_is_pending();
        self.realism_attack_pending = false;
        self.held = false;
        self.amp_env.release();
        if attack_is_pending {
            self.pending_samples = 0;
            for stream in self
                .playback
                .iter_mut()
                .chain(self.layer_secondary.iter_mut())
                .chain(self.layer_crossfade_playback.iter_mut())
            {
                stream.active = false;
            }
            self.layer_active = false;
            self.active = self.steal_crossfading;
        }
        for stream in self
            .playback
            .iter_mut()
            .chain(self.crossfade_playback.iter_mut())
            .chain(self.layer_secondary.iter_mut())
            .chain(self.layer_crossfade_playback.iter_mut())
        {
            stream.exit_loop();
        }
    }
}
