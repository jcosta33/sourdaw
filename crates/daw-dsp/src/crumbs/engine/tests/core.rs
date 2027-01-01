//! Core engine behaviour tests.

#[cfg(test)]
mod tests {
    use crate::crumbs::engine::*;
    use crate::crumbs::types::CrumbsCommand;
    use crate::crumbs::types::CrumbsParam;

    /// Arm, feed `frames` over-threshold samples, stop — one full take.
    fn record_take(engine: &mut CrumbsEngine, frames: usize) {
        engine.handle_command(CrumbsCommand::ArmRecording {
            threshold: 0.01,
            target_pad: 0,
            max_duration_secs: 10.0,
        });
        let left = vec![0.5f32; frames];
        let right = vec![0.5f32; frames];
        engine.process_record_input(&left, &right);
        engine.handle_command(CrumbsCommand::StopRecording);
    }

    /// Regression (audit F1): `commit_recording` consumed the record
    /// buffers with `mem::take`, leaving capacity 0. The next arm clamped
    /// `record_max_samples` to 0, so take 2 auto-committed a 1-frame
    /// sample on its second input sample and hijacked `active_sample_id`.
    #[test]
    fn second_take_commits_full_buffer() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        record_take(&mut engine, 1000);
        assert_eq!(engine.record_state(), RecordState::Idle);
        assert_eq!(engine.sample_pool().count(), 1);
        let first_id = engine.active_sample_id().expect("take 1 sets active");
        assert_eq!(
            engine.sample_pool().get(first_id).unwrap().meta.frame_count,
            1000
        );

        record_take(&mut engine, 2000);
        assert_eq!(engine.record_state(), RecordState::Idle);
        assert_eq!(
            engine.sample_pool().count(),
            2,
            "take 2 must add its own pool entry"
        );
        let second_id = engine.active_sample_id().expect("take 2 sets active");
        let second = engine.sample_pool().get(second_id).unwrap();
        assert_eq!(
            second.meta.frame_count, 2000,
            "take 2 committed a {}-frame artifact (capacity was consumed by take 1)",
            second.meta.frame_count
        );
        assert_eq!(second.left.len(), 2000);
        assert_eq!(second.right.len(), 2000);
    }

    /// A third take must keep working too — the record buffers keep their
    /// pre-allocated capacity across any number of commits.
    #[test]
    fn recording_capacity_survives_repeated_takes() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        for take in 1..=3usize {
            record_take(&mut engine, 500 * take);
            let id = engine.active_sample_id().expect("take sets active");
            assert_eq!(
                engine.sample_pool().get(id).unwrap().meta.frame_count as usize,
                500 * take,
                "take {take} frame count"
            );
        }
        assert_eq!(engine.sample_pool().count(), 3);
    }

    #[test]
    fn non_finite_tune_preserves_the_last_finite_engine_value() {
        let mut engine = CrumbsEngine::new(44_100.0);
        engine.set_param(CrumbsParam::Tune, 12.0);

        engine.set_param(CrumbsParam::Tune, f32::NAN);
        engine.set_param(CrumbsParam::Tune, f32::INFINITY);

        assert_eq!(engine.tune_cents, 1_200.0);
    }

    /// A block with no active voices leaves the caller's buffers untouched
    /// (nothing to add) and must report zero peak — the metering path does
    /// not read level back out of whatever the buffer already held.
    #[test]
    fn an_idle_engine_reports_no_peak_over_a_prefilled_mix() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let mut left = [0.25f32; 64];
        let mut right = [0.25f32; 64];

        engine.process_block(&mut left, &mut right);

        assert_eq!(
            left, [0.25f32; 64],
            "an idle engine must not alter the caller's mix"
        );
        assert_eq!(
            right, [0.25f32; 64],
            "an idle engine must not alter the caller's mix"
        );
        assert_eq!(engine.read_peak_left(), 0.0);
        assert_eq!(engine.read_peak_right(), 0.0);
    }

    /// Build an engine with one triggered voice and process one block into
    /// buffers pre-filled with `fill`, identically driven regardless of
    /// `fill`.
    fn triggered_voice_engine(fill: f32) -> CrumbsEngine {
        let mut engine = CrumbsEngine::new(44_100.0);
        let pcm: Vec<f32> = (0..4_800)
            .map(|frame| (frame as f32 / 44_100.0 * 440.0 * std::f32::consts::TAU).sin() * 0.8)
            .collect();
        let sample_id = engine.add_sample(std::sync::Arc::new(
            crate::crumbs::sample::SampleData::from_mono(pcm, 44_100),
        ));
        engine.set_active_sample(sample_id);
        engine.handle_command(CrumbsCommand::NoteOn {
            note: 60,
            velocity: 100,
        });

        let mut left = [fill; 64];
        let mut right = [fill; 64];
        engine.process_block(&mut left, &mut right);
        engine
    }

    /// The reported peak is the sampler's own contribution for the block,
    /// not the level of whatever the caller's buffer already carried. On
    /// the native master chain that buffer holds the rest of the mix, so
    /// summing before taking the peak would report mix-plus-voice instead
    /// of the voice alone — two identically driven engines differing only
    /// in the buffer's starting content must report the same peak.
    #[test]
    fn the_peak_is_the_voice_not_the_mix() {
        let zeroed_engine = triggered_voice_engine(0.0);
        let half_filled_engine = triggered_voice_engine(0.5);

        assert!(
            zeroed_engine.read_peak_left() > 0.0,
            "the triggered voice must produce audible output for this test to be meaningful"
        );
        assert_eq!(
            zeroed_engine.read_peak_left(),
            half_filled_engine.read_peak_left(),
            "the reported peak must not depend on the caller's buffer contents"
        );
        assert_eq!(
            zeroed_engine.read_peak_right(),
            half_filled_engine.read_peak_right(),
            "the reported peak must not depend on the caller's buffer contents"
        );
    }

    #[test]
    fn voice_scoped_note_off_leaves_another_sources_same_channel_same_pitch_voice_sounding() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let pcm = vec![0.1_f32; 4_800];
        let sample_id = engine.add_sample(std::sync::Arc::new(
            crate::crumbs::sample::SampleData::from_mono(pcm, 44_100),
        ));
        engine.set_active_sample(sample_id);
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::Release,
            value: 0.0,
        });
        engine.handle_command(CrumbsCommand::NoteOnWithVoice {
            note: 60,
            velocity: 100,
            channel: 2,
            voice_id: 1,
        });
        engine.handle_command(CrumbsCommand::NoteOnWithVoice {
            note: 60,
            velocity: 90,
            channel: 2,
            voice_id: 2,
        });
        assert_eq!(engine.active_voices_with_note(60), 2);

        engine.handle_command(CrumbsCommand::NoteOffWithVoice {
            note: 60,
            voice_id: 1,
        });
        let mut left = [0.0_f32; 64];
        let mut right = [0.0_f32; 64];
        engine.process_block(&mut left, &mut right);

        assert_eq!(engine.active_voices_with_note(60), 1);
        assert_eq!(
            engine
                .voices
                .iter()
                .filter(|voice| voice.active)
                .map(|voice| (voice.voice_id, voice.channel))
                .collect::<Vec<_>>(),
            vec![(Some(2), 2)]
        );

        engine.handle_command(CrumbsCommand::NoteOff { note: 60 });
        engine.process_block(&mut left, &mut right);
        assert_eq!(engine.active_voices_with_note(60), 0);
    }

    fn add_constant_mono_sample(engine: &mut CrumbsEngine, frames: usize, value: f32) -> SampleId {
        let pcm = vec![value; frames];
        engine.add_sample(std::sync::Arc::new(
            crate::crumbs::sample::SampleData::from_mono(pcm, 44_100),
        ))
    }

    fn render_frames_peak(engine: &mut CrumbsEngine, total_frames: usize) -> f32 {
        let mut peak = 0.0_f32;
        let mut remaining = total_frames;
        let mut left = [0.0_f32; 128];
        let mut right = [0.0_f32; 128];
        while remaining > 0 {
            let chunk = remaining.min(128);
            left[..chunk].fill(0.0);
            right[..chunk].fill(0.0);
            engine.process_block(&mut left[..chunk], &mut right[..chunk]);
            for &sample in left[..chunk].iter().chain(right[..chunk].iter()) {
                peak = peak.max(sample.abs());
            }
            remaining -= chunk;
        }
        peak
    }

    #[test]
    fn slice_mode_oneshot_ignores_loop_mode_and_stops_after_slice_ends() {
        for loop_mode_value in [1.0_f32, 2.0, 3.0] {
            let mut engine = CrumbsEngine::new(44_100.0);
            let sample_id = add_constant_mono_sample(&mut engine, 1_600, 0.5);
            engine.set_active_sample(sample_id);
            engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Slice));
            engine.handle_command(CrumbsCommand::SetParam {
                param: CrumbsParam::LoopMode,
                value: loop_mode_value,
            });
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 36,
                velocity: 100,
            });
            engine.handle_command(CrumbsCommand::NoteOff { note: 36 });

            let peak = render_frames_peak(&mut engine, 512);
            assert!(
                peak > 0.0,
                "slice voice with LoopMode={loop_mode_value} must produce audible output"
            );
            assert_eq!(engine.playable_voice_count(), 0);
            assert_eq!(engine.read_active_voice_count(), 0);

            let mut left = [0.0_f32; 128];
            let mut right = [0.0_f32; 128];
            engine.process_block(&mut left, &mut right);
            assert!(left.iter().all(|&sample| sample == 0.0));
            assert!(right.iter().all(|&sample| sample == 0.0));
        }
    }

    #[test]
    fn quick_mode_sustain_loop_continues_while_held_and_releases_cleanly() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let sample_id = add_constant_mono_sample(&mut engine, 512, 0.5);
        engine.set_active_sample(sample_id);
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopMode,
            value: 1.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopStart,
            value: 64.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopEnd,
            value: 256.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::Release,
            value: 0.005,
        });
        engine.handle_command(CrumbsCommand::NoteOn {
            note: 60,
            velocity: 100,
        });

        let held_peak = render_frames_peak(&mut engine, 1_024);
        assert!(held_peak > 0.0);
        assert_eq!(engine.playable_voice_count(), 1);
        let mut tail_left = [0.0_f32; 128];
        let mut tail_right = [0.0_f32; 128];
        engine.process_block(&mut tail_left, &mut tail_right);
        assert!(
            tail_left
                .iter()
                .chain(tail_right.iter())
                .any(|&sample| sample.abs() > 0.0),
            "held sustain loop must still output audio past sample length"
        );

        engine.handle_command(CrumbsCommand::NoteOff { note: 60 });
        render_frames_peak(&mut engine, 1_024);
        assert_eq!(engine.playable_voice_count(), 0);
        assert_eq!(engine.read_active_voice_count(), 0);

        let mut silent_left = [0.0_f32; 128];
        let mut silent_right = [0.0_f32; 128];
        engine.process_block(&mut silent_left, &mut silent_right);
        assert!(silent_left.iter().all(|&sample| sample == 0.0));
        assert!(silent_right.iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn quick_mode_oneshot_suppresses_loop_and_matches_admission_work_units() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let sample_id = add_constant_mono_sample(&mut engine, 512, 0.5);
        engine.set_active_sample(sample_id);
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::PlaybackMode,
            value: 0.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopMode,
            value: 1.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopStart,
            value: 128.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopEnd,
            value: 384.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopCrossfade,
            value: 64.0,
        });

        engine.handle_command(CrumbsCommand::NoteOn {
            note: 60,
            velocity: 100,
        });
        engine.handle_command(CrumbsCommand::NoteOff { note: 60 });
        assert_eq!(engine.resampling_work_units(), 8);

        let peak = render_frames_peak(&mut engine, 400);
        assert!(peak > 0.0);
        assert_eq!(engine.playable_voice_count(), 1);

        render_frames_peak(&mut engine, 256);
        assert_eq!(engine.playable_voice_count(), 0);
        assert_eq!(engine.read_active_voice_count(), 0);

        let mut silent_left = [0.0_f32; 128];
        let mut silent_right = [0.0_f32; 128];
        engine.process_block(&mut silent_left, &mut silent_right);
        assert!(silent_left.iter().all(|&sample| sample == 0.0));
        assert!(silent_right.iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn quick_mode_oneshot_admission_does_not_double_charge_suppressed_crossfade() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let sample_id = add_constant_mono_sample(&mut engine, 1_024, 0.5);
        engine.set_active_sample(sample_id);

        for _ in 0..(MAX_VOICES - 1) {
            engine.handle_command(CrumbsCommand::NoteOn {
                note: 72,
                velocity: 100,
            });
        }
        assert_eq!(engine.playable_voice_count(), MAX_VOICES - 1);
        assert_eq!(engine.resampling_work_units(), (MAX_VOICES - 1) * 49);

        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::PlaybackMode,
            value: 0.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopMode,
            value: 1.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopStart,
            value: 128.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopEnd,
            value: 512.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopCrossfade,
            value: 64.0,
        });
        engine.handle_command(CrumbsCommand::NoteOn {
            note: 72,
            velocity: 100,
        });

        assert_eq!(engine.playable_voice_count(), MAX_VOICES);
        assert_eq!(engine.resampling_work_units(), MAX_RESAMPLING_WORK_UNITS);
    }

    #[test]
    fn quick_mode_loop_off_with_nonzero_loop_end_plays_full_sample() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let sample_id = add_constant_mono_sample(&mut engine, 512, 0.5);
        engine.set_active_sample(sample_id);
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopEnd,
            value: 256.0,
        });
        engine.handle_command(CrumbsCommand::NoteOn {
            note: 60,
            velocity: 100,
        });

        let peak = render_frames_peak(&mut engine, 320);
        assert!(peak > 0.0);
        assert_eq!(engine.playable_voice_count(), 1);

        render_frames_peak(&mut engine, 256);
        assert_eq!(engine.playable_voice_count(), 0);
    }

    #[test]
    fn selecting_a_different_sample_resets_stale_loop_settings() {
        let mut engine = CrumbsEngine::new(44_100.0);
        let sample_a = add_constant_mono_sample(&mut engine, 2_048, 0.5);
        let sample_b = add_constant_mono_sample(&mut engine, 512, 0.5);

        engine.set_active_sample(sample_a);
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopMode,
            value: 1.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopStart,
            value: 100.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopEnd,
            value: 1000.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopCrossfade,
            value: 128.0,
        });

        assert_eq!(engine.quick.loop_mode, LoopMode::Forward);
        assert_eq!(engine.quick.loop_start, 100);
        assert_eq!(engine.quick.loop_end, 1000);
        assert_eq!(engine.quick.loop_crossfade, 128);
        assert_eq!(engine.slice.loop_mode, LoopMode::Forward);
        assert_eq!(engine.slice.loop_crossfade, 128);

        engine.set_active_sample(sample_b);
        assert_eq!(engine.quick.loop_mode, LoopMode::Off);
        assert_eq!(engine.quick.loop_start, 0);
        assert_eq!(engine.quick.loop_end, 0);
        assert_eq!(engine.quick.loop_crossfade, LOOP_CROSSFADE_DEFAULT);
        assert_eq!(engine.slice.loop_mode, LoopMode::Off);
        assert_eq!(engine.slice.loop_crossfade, LOOP_CROSSFADE_DEFAULT);

        engine.handle_command(CrumbsCommand::NoteOn {
            note: 60,
            velocity: 100,
        });
        let peak = render_frames_peak(&mut engine, 1_024);
        assert!(peak > 0.0);
        assert_eq!(engine.playable_voice_count(), 0);
    }

    #[test]
    fn reselecting_same_sample_and_initial_selection_preserve_loop_settings() {
        let mut engine = CrumbsEngine::new(44_100.0);
        assert_eq!(engine.active_sample_id(), None);

        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopMode,
            value: 1.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopStart,
            value: 64.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopEnd,
            value: 256.0,
        });
        engine.handle_command(CrumbsCommand::SetParam {
            param: CrumbsParam::LoopCrossfade,
            value: 100.0,
        });

        let sample_a = add_constant_mono_sample(&mut engine, 512, 0.5);
        engine.set_active_sample(sample_a);
        assert_eq!(engine.quick.loop_mode, LoopMode::Forward);
        assert_eq!(engine.quick.loop_start, 64);
        assert_eq!(engine.quick.loop_end, 256);
        assert_eq!(engine.quick.loop_crossfade, 100);
        assert_eq!(engine.slice.loop_mode, LoopMode::Forward);
        assert_eq!(engine.slice.loop_crossfade, 100);

        engine.set_active_sample(sample_a);
        assert_eq!(engine.quick.loop_mode, LoopMode::Forward);
        assert_eq!(engine.quick.loop_start, 64);
        assert_eq!(engine.quick.loop_end, 256);
        assert_eq!(engine.quick.loop_crossfade, 100);
        assert_eq!(engine.slice.loop_mode, LoopMode::Forward);
        assert_eq!(engine.slice.loop_crossfade, 100);
    }
}
