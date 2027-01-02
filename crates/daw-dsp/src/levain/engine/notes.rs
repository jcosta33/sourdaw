use super::super::fallback::MAX_FALLBACK_VOICES;
use super::super::legato::LegatoResult;
use super::super::mic::MAX_MIC_POSITIONS;
use super::super::release::DeferredRelease;
use super::super::types::*;
use super::super::voice::{NoteOnEvent, NoteZones};
use super::dynamic_layers::cc1_to_dynamic;
use super::{LevainEngine, MAX_ROUND_ROBIN_CANDIDATES};

impl LevainEngine {
    // -----------------------------------------------------------------------
    // MIDI event processing
    // -----------------------------------------------------------------------

    pub fn note_on(&mut self, note: u8, velocity: u8) {
        self.note_on_with_channel(note, velocity, 0);
    }

    /// Note-on carrying the MPE member channel that owns the note.
    /// Channel 0 is the non-MPE default and what `note_on` uses.
    pub fn note_on_with_channel(&mut self, note: u8, velocity: u8, channel: u8) {
        // Check if this is a keyswitch.
        if self.articulation.handle_note_on(note, velocity) {
            return; // consumed as keyswitch
        }

        // Auto-articulation: every note-on feeds the runs detector; when the
        // feature is enabled and no explicit articulation is active (no
        // keyswitch, CC split, velocity split, or authored override chose
        // one), the detector's suggestion decides which layer the note
        // plays. `suggest` at note-on can only see the overlap and the
        // recent speed — the duration half of its judgement has no note to
        // measure yet — so it returns Legato for overlapping notes, Runs for
        // fast passages, and Sustain otherwise. Banks that lack the
        // suggested layer degrade through the missing-articulation fallback,
        // so a suggestion the instrument can't play still sounds.
        self.auto_articulation
            .record_note_on(self.elapsed_samples as f32 / self.sample_rate);
        let mut articulation = self.articulation.current;
        if self.auto_articulation.enabled && !self.articulation.explicit {
            let has_overlap = self
                .voice_pool
                .voices
                .iter()
                .any(|voice| voice.active && voice.held);
            if let Some(suggested) = self.auto_articulation.suggest(has_overlap) {
                articulation = suggested as ArticulationId;
            }
        }

        self.note_on_with_channel_and_articulation(note, velocity, channel, articulation);
    }

    /// Note-on with an immutable per-note articulation selected by project truth.
    pub fn note_on_with_channel_and_articulation(
        &mut self,
        note: u8,
        velocity: u8,
        channel: u8,
        articulation: u16,
    ) {
        let mut art = articulation;

        // Track for release triggers.
        self.release_tracker.note_on(note);

        // Track for auto-divisi.
        self.auto_divisi.note_on(note);

        // Generate humanization for this note.
        let humanize = self.humanizer.generate();

        // Compute gain from velocity, expression, and divisi.
        let vel_gain = velocity as f32 / 127.0;
        let divisi_gain = self.auto_divisi.divisi_gain();
        let gain = vel_gain * humanize.dynamic_scale * divisi_gain;

        // Determine current dynamic from CC1 for legato transition lookup.
        let cc1_normalized = self.expression.crossfader.current_cc1();
        let current_dynamic = cc1_to_dynamic(cc1_normalized);

        // Resolve zones BEFORE allocating a voice (avoid stealing a voice for nothing).
        let mut zones = self.resolve_note_zones(art, note, velocity);

        // A per-note articulation is a fixed id from the project's 28-name
        // table, assigned without consulting the instrument the track is
        // pointed at, and every shipped bank is a subset of that table. An id
        // the bank has no zones for used to fall straight through to the
        // fallback tone below — which `commit_sample_bank` disables the moment
        // real samples load, so the note produced no voice and no sound at all.
        // Degrade to the articulation the channel is already on, which is what
        // the same note plays when it carries no per-note articulation.
        if zones.is_none() && art != self.articulation.current {
            art = self.articulation.current;
            zones = self.resolve_note_zones(art, note, velocity);
        }

        // The articulation the patch selects for the channel can itself name a
        // layer the loaded bank does not ship: the woodwinds defaults offer
        // Legato (16) and the shipped Flutes bank declares only Sustain (0)
        // and Staccato (8). Every note-on lookup for such a selection is
        // empty and the sine fallback is disabled on a committed bank, so the
        // note produced no voice and no sound. Degrade to the bank's playable
        // default, Sustain, only when the selected layer has no zones at all:
        // an articulation the bank ships keeps its own zones.
        let sustain = ArticulationType::Sustain as ArticulationId;
        if zones.is_none()
            && self.articulation.current != sustain
            && !self.zone_map.has_articulation(self.articulation.current)
        {
            art = sustain;
            zones = self.resolve_note_zones(art, note, velocity);
        }

        let Some(zones) = zones else {
            // No samples loaded — use fallback sine tone so the instrument isn't silent.
            let generation = self.allocate_note_generation();
            self.fallback
                .note_on_with_identity(note, channel, generation, gain);
            if self.render_quantum.prepared && self.fallback.active_count() > 0 {
                self.render_quantum.fallback_active = true;
            }
            for realism in self.realism.iter_mut() {
                realism.note_on(note);
            }
            return;
        };

        // Now allocate voice and check legato (after confirming we have a zone).
        let mut voice_idx = self.voice_pool.allocate();
        let mut sounding_mics = [false; MAX_MIC_POSITIONS];
        for (mic, sounding) in sounding_mics.iter_mut().enumerate() {
            *sounding = mic < zones.mic_count() && zones.zone(mic).is_some();
        }
        let legato_result =
            self.legato
                .note_on(note, velocity, voice_idx, current_dynamic, &sounding_mics);
        // A held key can outlive its recording or remember a recycled slot.
        // A real delay needs a fresh attack even at its last silent frame;
        // a zero-delay realism callback alone must not split a queued slur.
        let legato_result = match legato_result {
            result @ (LegatoResult::TrueTransition {
                from_note,
                from_voice,
                ..
            }
            | LegatoResult::SyntheticGlide {
                from_note,
                from_voice,
                ..
            }) => match self.voice_pool.voices.get(from_voice) {
                Some(voice) if voice.active && voice.note == from_note => {
                    if voice.delayed_attack_is_pending() {
                        // Trigger replaces this unheard attack in its own slot,
                        // cancelling its pending PCM and realism callback.
                        voice_idx = from_voice;
                        self.legato.rebind_last_held_voice(from_voice);
                        LegatoResult::Normal
                    } else if voice.is_sounding() {
                        result
                    } else {
                        LegatoResult::Normal
                    }
                }
                _ => LegatoResult::Normal,
            },
            result => result,
        };

        // Per-voice vibrato init — independent phase + rate scale for
        // ensemble decorrelation (spec §4.2). Captured once so each arm
        // below can apply them after triggering.
        let vibrato_phase = humanize.vibrato_phase;
        let vibrato_rate_scale = humanize.vibrato_rate_scale;

        let generation = self.allocate_note_generation();
        let release_start_sample = self.release_tracker.current_sample();
        let fresh_attack = matches!(&legato_result, LegatoResult::Normal);
        match legato_result {
            LegatoResult::Normal => {
                let voice = &mut self.voice_pool.voices[voice_idx];
                voice.trigger(
                    NoteOnEvent::new(note, channel, velocity),
                    &zones,
                    art,
                    gain,
                    &self.sample_pool,
                );
                voice.generation = generation;
                voice.release_start_sample = release_start_sample;
                voice.vibrato_phase = vibrato_phase;
                voice.vibrato_rate_scale = vibrato_rate_scale;
                voice.apply_note_humanization(&humanize, self.sample_rate, &self.sample_pool);
                // Ensemble attack spread offsets fresh attacks only: a legato
                // transition continues a sounding line and has no attack to spread.
                voice.delay_onset(
                    self.ensemble_timing
                        .onset_delay_samples(note, self.sample_rate),
                );
                voice.defer_realism_attack();
                self.attach_dynamic_layer(voice_idx, art, note, &zones, velocity);
                self.prepare_interior_voice(voice_idx);
            }
            LegatoResult::TrueTransition {
                from_voice,
                transitions,
                crossfade_out,
                ..
            } => {
                // Fade out the old voice. Its own release curve is the
                // "into the transition" ramp `crossfade_in` names — this
                // voice pool has no independent stream to apply a second,
                // separately-timed crossfade to that departing voice.
                self.voice_pool.voices[from_voice].release();
                let voice = &mut self.voice_pool.voices[voice_idx];
                voice.trigger(
                    NoteOnEvent::new(note, channel, velocity),
                    &zones,
                    art,
                    gain,
                    &self.sample_pool,
                );
                voice.generation = generation;
                voice.release_start_sample = release_start_sample;
                voice.vibrato_phase = vibrato_phase;
                voice.vibrato_rate_scale = vibrato_rate_scale;
                voice.apply_note_humanization(&humanize, self.sample_rate, &self.sample_pool);
                // Audit F7: play the looked-up transition sample and
                // crossfade into the sustain zone `trigger()` just set up,
                // instead of crossfading that zone against itself.
                // `root_key: note` plays it at its recorded pitch —
                // transition samples are captured per interval, unlike a
                // single-note zone that needs root-key pitch correction.
                let mut transition_samples = [None; MAX_MIC_POSITIONS];
                for (mic, transition) in transitions.iter().enumerate() {
                    if let Some(transition) = transition {
                        transition_samples[mic] = Some(SampleRef {
                            sample_id: transition.sample_id,
                            root_key: note,
                            tune_cents: 0,
                            start: 0,
                            end: 0,
                            loop_mode: LoopMode::NoLoop,
                            loop_start: 0,
                            loop_end: 0,
                            loop_crossfade: 0,
                        });
                    }
                }
                voice.start_legato_transition(
                    &transition_samples,
                    &crossfade_out,
                    note,
                    self.sample_rate,
                    &self.sample_pool,
                );
                self.reattach_dynamic_layer(voice_idx, art, note, &zones, velocity);
                self.prepare_interior_voice(voice_idx);
            }
            LegatoResult::SyntheticGlide {
                from_voice,
                glide_time,
                ..
            } => {
                // Reuse the existing voice and crossfade to the new zone.
                // The reused voice keeps its existing vibrato state (it's
                // a continuous slur, not a fresh attack).
                // The incoming zones enter at the outgoing streams' elapsed
                // time, so the slur adds no second attack even when mic
                // positions have different decoded sample rates.
                self.voice_pool.voices[from_voice].update_dynamic_layer_gains(cc1_normalized);
                self.voice_pool.voices[from_voice].start_crossfade(
                    &zones,
                    note,
                    glide_time,
                    self.sample_rate,
                    &self.sample_pool,
                );
                {
                    let voice = &mut self.voice_pool.voices[from_voice];
                    voice.note = note;
                    // A synthetic glide reuses the sounding voice, so it
                    // must inherit the new note's expression address.
                    voice.channel = channel;
                    voice.generation = generation;
                    voice.release_start_sample = release_start_sample;
                    voice.articulation = art;
                    voice.held = true;
                }
                self.reattach_dynamic_layer(from_voice, art, note, &zones, velocity);
                self.legato.rebind_last_held_voice(from_voice);
                if self.render_quantum.prepared {
                    let cc1 = self.expression.crossfader.current_cc1();
                    let voice = &mut self.voice_pool.voices[from_voice];
                    voice.apply_render_pitch();
                    voice.update_dynamic_layer_gains(cc1);
                }
            }
        }
        if !fresh_attack {
            for realism in self.realism.iter_mut() {
                realism.note_on(note);
            }
        }
    }

    pub fn note_off(&mut self, note: u8) {
        // Check if this was a keyswitch release.
        if self.articulation.handle_note_off(note) {
            return;
        }

        // A release tail is still active, but it belongs to an earlier
        // note-off and cannot make the current held attack count as heard.
        let matching_voices = self.voice_pool.voices.iter().filter(|voice| {
            voice.active
                && voice.held
                && voice.note == note
                && self
                    .pending_note_off_channel
                    .is_none_or(|channel| voice.channel == channel)
        });
        let mut has_pending_attack = false;
        let mut has_started_attack = false;
        let mut first_matching_voice = None;
        let mut started_voice = None;
        for voice in matching_voices {
            let started = !voice.attack_is_pending();
            if first_matching_voice.is_none() {
                first_matching_voice = Some((voice.articulation, voice.velocity));
            }
            has_pending_attack |= !started;
            has_started_attack |= started;
            if started && started_voice.is_none() {
                started_voice = Some((
                    voice.articulation,
                    voice.velocity,
                    voice.release_start_sample,
                ));
            }
        }
        let (release_articulation, release_velocity) = started_voice
            .map(|(art, vel, _)| (art, vel))
            .or(first_matching_voice)
            .unwrap_or((self.articulation.current, 100));
        let started_start_sample = started_voice.map_or(0, |(_, _, start)| start);
        let has_fallback_attack = self
            .fallback
            .has_started_note_matching(note, self.pending_note_off_channel);
        let owns_attack = has_pending_attack || has_started_attack || has_fallback_attack;
        let sounds_release = has_started_attack || has_fallback_attack;
        // An obsolete key or member channel cannot lift the bow of the note
        // that replaced it, or make a never-heard attack emit a release burst.
        if sounds_release {
            for realism in self.realism.iter_mut() {
                realism.note_off(note);
            }
        }

        // Update legato tracking.
        self.legato.note_off(note);

        // Track auto-divisi.
        self.auto_divisi.note_off(note);

        // Check sustain pedal — defer release until pedal is lifted.
        let cc1 = self.expression.crossfader.current_cc1();
        if self.expression.sustain_pedal {
            if owns_attack {
                let mut idx = 0;
                while idx < self.voice_pool.voices.len() {
                    let entry = {
                        let voice = &self.voice_pool.voices[idx];
                        if voice.active
                            && voice.held
                            && voice.note == note
                            && self
                                .pending_note_off_channel
                                .is_none_or(|channel| voice.channel == channel)
                        {
                            Some(DeferredRelease {
                                note,
                                channel: voice.channel,
                                generation: voice.generation,
                                cc1,
                                articulation: voice.articulation,
                                velocity: voice.velocity,
                            })
                        } else {
                            None
                        }
                    };
                    if let Some(entry) = entry {
                        if let Some(overflow) = self.pedal_deferred.defer_note_off(entry) {
                            self.fire_deferred_release(overflow, 0);
                        }
                    }
                    idx += 1;
                }

                let mut fb_matches = [(0u8, 0u64); MAX_FALLBACK_VOICES];
                let fb_count = self.fallback.collect_held_matching(
                    note,
                    self.pending_note_off_channel,
                    &mut fb_matches,
                );
                for &(fb_channel, fb_generation) in fb_matches.iter().take(fb_count) {
                    let entry = DeferredRelease {
                        note,
                        channel: fb_channel,
                        generation: fb_generation,
                        cc1,
                        articulation: self.articulation.current,
                        velocity: 100,
                    };
                    if let Some(overflow) = self.pedal_deferred.defer_note_off(entry) {
                        self.fire_deferred_release(overflow, 0);
                    }
                }
            }
            return;
        }

        self.fallback
            .note_off_matching(note, self.pending_note_off_channel);
        self.voice_pool
            .release_note_matching(note, self.pending_note_off_channel);
        // Fire release trigger if available (audit F5), after releasing sounding voices
        // so the new release-trigger voice is not immediately silenced by this note-off.
        if sounds_release {
            self.trigger_release_if_available(
                note,
                cc1,
                0,
                release_articulation,
                release_velocity,
                started_start_sample,
            );
        } else if !self.voice_pool.has_held_note(note) && !self.fallback.has_started_note(note) {
            self.release_tracker.note_off(note, cc1);
        }
    }

    /// Note-off narrowed to one MPE member channel, so releasing a note on
    /// one member channel cannot silence a different note sounding the same
    /// pitch on another (audit MD-2).
    pub fn note_off_on_channel(&mut self, note: u8, channel: u8) {
        self.pending_note_off_channel = Some(channel);
        self.note_off(note);
        self.pending_note_off_channel = None;
    }

    /// Silent all-notes-off used by the transport on stop. Releases every
    /// active voice without firing per-note realism release transients —
    /// sending a `note_off` for all 128 MIDI notes to clear state would
    /// otherwise retrigger the bow-lift noise burst 128 times and sum into
    /// an audible "ksshh" on every stop.
    /// Keyswitch articulation selection is intentionally preserved.
    pub fn all_notes_off(&mut self) {
        self.voice_pool.release_all();
        self.fallback.release_all();
        self.legato.all_notes_off();
        self.auto_divisi.clear();
        self.release_tracker.clear_all();
        // Drop old pedal callbacks before a new note can reuse its pitch.
        self.pedal_deferred.clear();
        self.pending_staggered_count = 0;
        self.render_quantum.pending_pedal_releases = false;
    }

    /// Apply MPE per-note expression to the voices held on `channel` at
    /// `note` (audit MD-2). A divisi or legato-crossfading note can own more
    /// than one voice, so every match is addressed rather than the first.
    pub fn note_expression(
        &mut self,
        note: u8,
        channel: u8,
        bend_semitones: f32,
        pressure: f32,
        slide: f32,
    ) {
        self.voice_pool.set_note_expression(
            note,
            channel,
            bend_semitones,
            pressure,
            slide,
            self.render_quantum.prepared,
        );
    }

    /// Every loaded mic position's zone for one note-on, sharing one
    /// round-robin ordinal so all positions play the same take. The ordinal
    /// moves on once per note when any position offers a choice. `None` when
    /// no loaded position has a zone for the note.
    pub(super) fn resolve_note_zones(
        &mut self,
        articulation: ArticulationId,
        note: u8,
        velocity: u8,
    ) -> Option<NoteZones> {
        let mics = self.loaded_mics();
        let round_robin = self.zone_map.round_robin_position(articulation, note);
        let mut zones = [None; MAX_MIC_POSITIONS];
        let mut round_robin_advances = false;
        for (mic, zone) in zones[..mics].iter_mut().enumerate() {
            let candidates =
                self.zone_map
                    .lookup_note_on(articulation, mic as MicId, note, velocity);
            let candidates = &candidates[..candidates.len().min(MAX_ROUND_ROBIN_CANDIDATES)];
            round_robin_advances |= candidates.len() > 1;
            *zone = self
                .zone_map
                .pick_round_robin(candidates, round_robin)
                .and_then(|zone_id| self.zone_map.get_zone(zone_id))
                .copied();
        }
        if round_robin_advances {
            self.zone_map.advance_round_robin(articulation, note);
        }
        NoteZones::new(zones, mics)
    }
}
