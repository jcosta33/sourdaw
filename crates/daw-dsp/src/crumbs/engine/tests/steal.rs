//! Voice stealing tier tests.

/// Voice stealing's bottom tier (audit F10).
#[cfg(test)]
mod steal_tier_tests {
    use crate::crumbs::engine::*;
    use crate::crumbs::types::CrumbsCommand;
    use crate::crumbs::types::CrumbsParam;

    const LOUD: u8 = 100;
    const QUIET: u8 = 4;
    /// The quiet voice sits well away from slot 0, which is what the previous
    /// index-ordered age scan returned.
    const QUIET_SLOT: usize = 100;
    /// Every pooled note is at or below the sample's root, so each voice costs
    /// the unity resampling budget and all 128 fit. Pitching up would spend the
    /// per-block work budget and `note_on` would start refusing notes, leaving
    /// the pool short of saturation and the steal path unreached.
    const ROOT_NOTE: u8 = 60;

    fn pooled_note(slot: usize) -> u8 {
        ROOT_NOTE - (slot % 24) as u8
    }

    /// A saturated pool of sustaining voices at mixed velocities.
    ///
    /// No note matches the incoming one, no choke group is set, and the block
    /// rendered at the end carries every envelope past its 1 ms attack into
    /// sustain — so `steal_priority` returns plain `Oldest` for all 128 and the
    /// choice is entirely the bottom tier's to make.
    fn saturated_mixed_velocity_engine() -> CrumbsEngine {
        let mut engine = CrumbsEngine::new(48_000.0);
        let pcm: Vec<f32> = (0..4_800)
            .map(|frame| (frame as f32 / 48_000.0 * 220.0 * std::f32::consts::TAU).sin() * 0.8)
            .collect();
        let sample_id = engine.add_sample(std::sync::Arc::new(
            crate::crumbs::sample::SampleData::from_mono(pcm, 48_000),
        ));
        engine.set_active_sample(sample_id);
        // Forward looping, so no voice runs off the end of a 100 ms sample and
        // frees its slot before the steal is asked for.
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopMode,
            value: 1.0,
        });

        for slot in 0..MAX_VOICES {
            engine.handle_command(CrumbsCommand::NoteOn {
                note: pooled_note(slot),
                velocity: if slot == QUIET_SLOT { QUIET } else { LOUD },
            });
        }
        assert_eq!(
            engine.playable_voice_count(),
            MAX_VOICES,
            "the pool is not saturated, so a further note would fill rather than steal"
        );

        let mut left = [0.0_f32; 256];
        let mut right = [0.0_f32; 256];
        engine.process_block(&mut left, &mut right);

        engine
    }

    /// With no same-note, choke or releasing candidate available, every voice
    /// reports `StealPriority::Oldest` and this scan decides between them. It
    /// used to return the first voice whose age exceeded the running maximum —
    /// under the equal ages of a pool struck together, slot 0 — so a sampler
    /// holding a sustained chord always cut the voice in the lowest slot,
    /// however loud it still was, while a near-inaudible one sat untouched.
    #[test]
    fn a_saturated_pool_of_sustaining_voices_gives_up_its_quietest() {
        let engine = saturated_mixed_velocity_engine();
        let incoming = ROOT_NOTE + 1;
        assert!(
            (0..MAX_VOICES).all(|slot| pooled_note(slot) != incoming),
            "the incoming note is already sounding, so this would be a same-note steal"
        );

        let target = engine
            .find_steal_target(incoming, 0, &[])
            .expect("a saturated pool of non-fading voices must offer a steal target");

        let stolen_velocity = (engine.voices[target].velocity * 127.0).round() as u8;
        assert_eq!(
            stolen_velocity, QUIET,
            "steal picked slot {target} at velocity {stolen_velocity}, not the pool's quietest \
             voice; the bottom tier is scanning by index or age instead of by level"
        );
        assert!(
            engine.voices[target].audible_level() < engine.voices[0].audible_level(),
            "the chosen voice is not quieter than slot 0, so this test cannot tell the level \
             scan and the index scan apart"
        );
    }

    /// The tiers above the bottom one are untouched: a retrigger of a pitch
    /// already sounding takes that voice, loud as it is against the quietest in
    /// the pool.
    #[test]
    fn a_same_note_retrigger_still_outranks_the_quietest_voice() {
        let engine = saturated_mixed_velocity_engine();
        let retriggered = pooled_note(7);
        assert_ne!(
            retriggered,
            pooled_note(QUIET_SLOT),
            "the retriggered pitch is the quiet voice's own, so the two tiers agree and this \
             test proves nothing"
        );

        let target = engine
            .find_steal_target(retriggered, 0, &[])
            .expect("a saturated pool must offer a steal target");

        assert_eq!(
            engine.voices[target].note, retriggered,
            "a same-note retrigger stole slot {target} (note {}) instead of a voice already \
             sounding that pitch",
            engine.voices[target].note
        );
    }

    /// A pool whose every voice is fading must still offer a steal target, and
    /// the fade it gives up must continue in the tail rather than restart.
    ///
    /// A dense choke-group roll fades every member of the group at once, so a
    /// hit inside those 3 ms arrives at a pool whose every voice is already
    /// leaving. The scan used to pass over all of them and return `None`,
    /// which `note_on` turns into a dropped note — silence where the musician
    /// struck. Displacement is what makes the fading pool safe to steal from:
    /// `move_voice_to_steal_tail` swaps the struct without resetting
    /// `steal_fade`, so the victim carries its position into the tail and
    /// `render_steal_tails` finishes the fade there. A restart is an audible
    /// level bump on a voice already most of the way out.
    ///
    /// Fades are begun directly here — the same call the choke pass makes —
    /// because the choke path itself is what
    /// `a_note_on_left_with_only_fading_voices_steals_one_and_lands_whole`
    /// exercises; this test pins the scan and the displacement mechanics.
    #[test]
    fn an_all_fading_pool_steals_a_fade_and_continues_it_in_the_tail() {
        let mut engine = saturated_mixed_velocity_engine();
        for voice in &mut engine.voices {
            voice.begin_steal_fade();
        }
        // Half of the 144-sample fade: every voice sits at ~0.5, mid-fade and
        // none close to retiring, so the pool stays saturated and the scan
        // cannot dodge into a free slot.
        let mut left = [0.0_f32; 72];
        let mut right = [0.0_f32; 72];
        engine.process_block(&mut left, &mut right);

        // Below every pooled pitch and fresh to the pool, so the note cannot
        // land through a free slot or a same-note steal.
        let incoming = ROOT_NOTE - 24;
        let victim = engine
            .find_steal_target(incoming, 0, &[])
            .expect("a saturated all-fading pool must offer a steal target");
        let victim_note = engine.voices[victim].note;
        let fade_at_steal = engine.voices[victim].steal_fade();
        assert!(
            (fade_at_steal - 0.5).abs() < 0.01,
            "the victim's fade was at {fade_at_steal}, not mid-fade; the fixture \
             drifted and the continuation assertions below lose their meaning"
        );

        engine.note_on(incoming, 100);

        assert_eq!(
            engine.active_voices_with_note(incoming),
            1,
            "the note was dropped: a pool of fading voices offered no steal target"
        );
        assert_eq!(
            engine.fading_steal_tail_count(),
            1,
            "the displaced voice did not land in a fade slot, so its de-click \
             was cut short instead of moved"
        );
        // The victim is finishing its fade in a tail from the exact position
        // it was displaced at — the same bits, moved. 1.0 here would be a
        // restart: a jump back up to full level on a voice that was at half.
        let tail = engine
            .steal_tails
            .iter()
            .position(|tail| tail.active && tail.note == victim_note)
            .expect("the displaced voice is not in a fade slot");
        assert_eq!(
            engine.steal_tails[tail].steal_fade(),
            fade_at_steal,
            "the displaced voice's fade restarted at displacement instead of \
             continuing from its position"
        );

        // The other half of the fade retires the tail. A restart would still
        // have half of its 3 ms left to run at this point.
        let mut left = [0.0_f32; 88];
        let mut right = [0.0_f32; 88];
        engine.process_block(&mut left, &mut right);
        assert_eq!(
            engine.fading_steal_tail_count(),
            0,
            "the carried fade outlived its remaining half — it restarted rather \
             than continued, or the tail never advanced it"
        );
        assert_eq!(
            engine.active_voices_with_note(incoming),
            1,
            "the incoming note did not survive the fade it displaced"
        );
    }

    /// A fading voice never outranks a live one — not even on the top tiers.
    ///
    /// This is the de-click invariant the old blanket skip carried: a voice
    /// the choke pass has just spent must not be handed straight back to the
    /// note that choked it, or to its own retrigger, while any live candidate
    /// exists. `steal_priority` reports a fading voice at the bottom tier
    /// *below* its own note and choke matches, so the incoming note's own
    /// fading instances lose to a live unrelated voice. Ranking the fade by
    /// its natural tiers instead would send every choke-group hit back into
    /// the group's dying fades and spend fresh material to spare them.
    ///
    /// A guard, not a regression proof: the pre-fix scan skipped fading voices
    /// outright and also came back with the live voice.
    #[test]
    fn a_fading_voice_loses_to_a_live_candidate_even_on_its_own_note() {
        let mut engine = saturated_mixed_velocity_engine();
        const LIVE_SLOT: usize = 7;
        for (index, voice) in engine.voices.iter_mut().enumerate() {
            if index != LIVE_SLOT {
                voice.begin_steal_fade();
            }
        }
        // Carried only by fading voices, and not by the one live slot.
        let retriggered = pooled_note(0);
        assert_ne!(
            pooled_note(LIVE_SLOT),
            retriggered,
            "the live slot carries the retriggered pitch, so this test cannot \
             tell a live candidate from a fading one"
        );

        let target = engine
            .find_steal_target(retriggered, 0, &[])
            .expect("a pool holding a live voice must offer a steal target");

        assert_eq!(
            target, LIVE_SLOT,
            "the scan took a fading voice for its own note although a live \
             candidate was available — a fading voice outranked a live one"
        );
    }

    /// Saturated pool of 128 voices at 1-octave transposition (+12 semitones, 49 units per voice)
    /// consumes exactly 128 * 49 = 6272 work units, admitting all 128 voices.
    /// Beyond 1 octave up (+24 semitones, 73 units per voice), the budget bounds the pool to
    /// 6272 / 73 = 85 voices.
    #[test]
    fn resampling_work_budget_admits_128_octave_up_voices_and_bounds_extreme_transpositions() {
        let mut engine = CrumbsEngine::new(48000.0);
        let sample = Arc::new(crate::crumbs::sample::SampleData::from_mono(
            vec![0.1; 4800],
            48000,
        ));
        let sample_id = engine.add_sample(sample);
        engine.set_active_sample(sample_id);

        // 1. 128 voices at +12 semitones (note 72 vs root 60):
        // Each costs 49 units. 128 * 49 = 6272 == MAX_RESAMPLING_WORK_UNITS.
        for _ in 0..MAX_VOICES {
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 72,
                velocity: 100,
            });
        }
        assert_eq!(
            engine.playable_voice_count(),
            MAX_VOICES,
            "all 128 voices at +12 semitones must fit in the resampling work budget"
        );
        assert_eq!(engine.resampling_work_units(), MAX_RESAMPLING_WORK_UNITS);

        // A 129th note at +12 semitones would require 49 more work units and is refused by budget.
        engine.handle_command(CrumbsCommand::NoteOn {
            note: 72,
            velocity: 100,
        });
        assert_eq!(
            engine.playable_voice_count(),
            MAX_VOICES,
            "a 129th note exceeding work budget must be refused"
        );

        // 2. High pitch-up (+24 semitones, note 84 vs root 60):
        // Each costs 73 units. Budget 6272 / 73 = 85 voices.
        engine.handle_command(CrumbsCommand::AllSoundOff);
        let mut left = [0.0f32; 1000];
        let mut right = [0.0f32; 1000];
        engine.process_block(&mut left, &mut right);

        for _ in 0..MAX_VOICES {
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 84,
                velocity: 100,
            });
        }
        assert_eq!(
            engine.playable_voice_count(),
            85,
            "voices at +24 semitones (73 units each) must be bounded by MAX_RESAMPLING_WORK_UNITS (6272 / 73 = 85)"
        );
    }
}
