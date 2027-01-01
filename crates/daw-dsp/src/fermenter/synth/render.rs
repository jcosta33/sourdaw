//! MasterSynth block rendering, MIDI application, and tail lifecycle.

use super::super::effects::{CompressorSettings, StereoWidth};
use super::{
    MasterSynth, MidiEvent, MIDI_EVENT_NOTE_EXPRESSION, MIDI_EVENT_NOTE_OFF, MIDI_EVENT_NOTE_ON,
    OUTPUT_QUIET_THRESHOLD, RENDER_QUANTUM_FRAMES,
};

impl MasterSynth {
    /// Process a block of audio with MIDI events.
    /// `left` and `right` are output buffers (will be overwritten).
    ///
    /// The render splits at each event's `offset`, so a note starts on the
    /// sample it was scheduled for instead of on the block boundary. `events`
    /// must be in non-decreasing `offset` order and is applied **in the order
    /// given** — never sorted here, because a note-off and a re-trigger of the
    /// same pitch at the same offset would swap under an unstable sort and
    /// leave the note silent. An out-of-order event is applied at the current
    /// cursor rather than retroactively; the caller owns the ordering.
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], events: &[MidiEvent]) {
        let block_size = left.len().min(right.len());
        let had_active_voices = self.renderable_active_voice_count() > 0;

        // Clear output
        left[..block_size].fill(0.0);
        right[..block_size].fill(0.0);

        if block_size > 0 {
            self.advance_layer_block_params();
        }

        let mut cursor = 0;
        for event in events {
            let event_offset = (event.offset as usize).min(block_size).max(cursor);
            if event_offset > cursor {
                self.render_layers(
                    &mut left[cursor..event_offset],
                    &mut right[cursor..event_offset],
                );
                cursor = event_offset;
            }
            self.apply_midi_event(event);
        }

        if cursor < block_size {
            self.render_layers(
                &mut left[cursor..block_size],
                &mut right[cursor..block_size],
            );
        }

        // ── Global effects ──────────────────────────────────────────

        // Tick smoothed params once per block
        let dist_drive = self.dist_drive.tick();
        let dist_mix = self.dist_mix.tick();
        let comp_mix = self.comp_mix.tick();
        let delay_feedback = self.delay_feedback.tick();
        let delay_mix = self.delay_mix.tick();
        let chorus_mix = self.chorus_mix.tick();
        let phaser_mix = self.phaser_mix.tick();
        let master_gain = self.master_gain.tick();
        let stereo_width = self.stereo_width.tick();

        // Apply distortion (pre-FX)
        if dist_mix > 0.001 {
            self.distortion.process_block(
                &mut left[..block_size],
                &mut right[..block_size],
                dist_drive,
                self.dist_tone,
                dist_mix,
            );
        }

        // Apply compressor (after distortion, before reverb)
        if comp_mix > 0.001 {
            self.compressor.process_block(
                &mut left[..block_size],
                &mut right[..block_size],
                CompressorSettings {
                    threshold: self.comp_threshold,
                    ratio: self.comp_ratio,
                    attack: self.comp_attack,
                    release: self.comp_release,
                    mix: comp_mix,
                },
                self.sample_rate,
            );
        }

        // Apply reverb (skip when mix is zero) — branch on reverb_type
        let reverb_mix = self.reverb_mix.tick();
        let reverb_decay = self.reverb_decay.tick();
        if reverb_mix > 0.001 {
            match self.reverb_type {
                1 => {
                    // FDN reverb
                    self.fdn_reverb.set_params(reverb_decay, reverb_mix, 0.5);
                    for i in 0..block_size {
                        let (rl, rr) = self.fdn_reverb.process(left[i], right[i]);
                        left[i] = rl;
                        right[i] = rr;
                    }
                }
                _ => {
                    // Plate reverb (default)
                    self.reverb.set_params(reverb_decay, reverb_mix, 0.5);
                    for i in 0..block_size {
                        let (rl, rr) = self.reverb.process(left[i], right[i]);
                        left[i] = rl;
                        right[i] = rr;
                    }
                }
            }
        }

        // Apply delay
        if delay_mix > 0.001 {
            self.delay.process_block(
                &mut left[..block_size],
                &mut right[..block_size],
                self.delay_time,
                delay_feedback,
                delay_mix,
            );
        }

        // Apply chorus
        if chorus_mix > 0.001 {
            self.chorus.process_block(
                &mut left[..block_size],
                &mut right[..block_size],
                self.chorus_rate,
                self.chorus_depth,
                chorus_mix,
            );
        }

        // Apply phaser (after chorus)
        if phaser_mix > 0.001 {
            self.phaser.process_block(
                &mut left[..block_size],
                &mut right[..block_size],
                self.phaser_rate,
                self.phaser_depth,
                phaser_mix,
            );
        }

        let effect_output_quiet = Self::block_is_quiet(&left[..block_size], &right[..block_size]);

        // Apply parametric EQ (after reverb/delay/chorus/phaser, before stereo width)
        self.eq
            .process_block(&mut left[..block_size], &mut right[..block_size]);

        let eq_output_quiet = Self::block_is_quiet(&left[..block_size], &right[..block_size]);

        // Apply stereo width (last effect before master gain)
        if (stereo_width - 1.0).abs() > 0.001 {
            StereoWidth::process_block(
                &mut left[..block_size],
                &mut right[..block_size],
                stereo_width,
            );
        }

        // Apply master gain
        if (master_gain - 1.0).abs() > 0.001 {
            for i in 0..block_size {
                left[i] *= master_gain;
                right[i] *= master_gain;
            }
        }

        let audible_output_quiet = Self::block_is_quiet(&left[..block_size], &right[..block_size]);
        self.update_lifecycle_after_block(
            effect_output_quiet && eq_output_quiet && audible_output_quiet,
            block_size,
            had_active_voices,
        );
    }

    pub(super) fn configured_tail_gap_samples(&self) -> u64 {
        let mut gap = RENDER_QUANTUM_FRAMES;
        if self.reverb_mix.value().max(self.reverb_mix.target()) > 0.001 {
            let reverb_gap = match self.reverb_type {
                1 => self.fdn_reverb.max_tail_gap_samples(),
                _ => self.reverb.max_tail_gap_samples(),
            };
            gap = gap.saturating_add(reverb_gap);
        }
        if self.delay_mix.value().max(self.delay_mix.target()) > 0.001 {
            gap = gap.saturating_add(self.delay.max_tail_gap_samples(self.delay_time));
        }
        if self.chorus_mix.value().max(self.chorus_mix.target()) > 0.001 {
            gap = gap.saturating_add(self.chorus.max_tail_gap_samples());
        }
        gap
    }

    fn block_is_quiet(left: &[f32], right: &[f32]) -> bool {
        left.iter()
            .chain(right)
            .all(|sample| sample.is_finite() && sample.abs() <= OUTPUT_QUIET_THRESHOLD)
    }

    fn update_lifecycle_after_block(
        &mut self,
        output_quiet: bool,
        frames: usize,
        had_active_voices: bool,
    ) {
        if had_active_voices
            || self.renderable_active_voice_count() > 0
            || self.wake_requested
            || !output_quiet
        {
            self.tail_samples_remaining = self.configured_tail_gap_samples();
        } else {
            self.tail_samples_remaining = self.tail_samples_remaining.saturating_sub(frames as u64);
        }
        self.last_output_quiet = output_quiet;
        self.wake_requested = false;
    }

    fn apply_midi_event(&mut self, event: &MidiEvent) {
        match event.kind {
            MIDI_EVENT_NOTE_ON => {
                self.note_on_with_channel(event.note, event.velocity, event.channel.unwrap_or(0));
            }
            MIDI_EVENT_NOTE_OFF => self.note_off_matching(event.note, event.channel),
            MIDI_EVENT_NOTE_EXPRESSION => self.note_expression(
                event.note,
                event.channel.unwrap_or(0),
                event.bend_semitones,
                event.pressure,
                event.slide,
            ),
            _ => {}
        }
    }

    fn advance_layer_block_params(&mut self) {
        let any_solo = self.layers[..self.num_active_layers]
            .iter()
            .any(|layer| layer.solo);

        for layer in &mut self.layers[..self.num_active_layers] {
            if layer.muted {
                continue;
            }
            if any_solo && !layer.solo {
                continue;
            }

            layer.advance_block_params();
        }
    }

    fn render_layers(&mut self, left: &mut [f32], right: &mut [f32]) {
        let block_size = left.len().min(right.len());
        if block_size == 0 {
            return;
        }

        let any_solo = self.layers[..self.num_active_layers].iter().any(|l| l.solo);

        for i in 0..self.num_active_layers {
            let layer = &mut self.layers[i];

            if layer.muted {
                continue;
            }
            if any_solo && !layer.solo {
                continue;
            }

            layer.render(
                &mut left[..block_size],
                &mut right[..block_size],
                &self.tables,
                self.sample_rate,
            );
        }
    }
}
