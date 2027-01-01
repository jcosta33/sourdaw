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
}
