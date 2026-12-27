//! Armed-pad recording commit tests.

#[cfg(test)]
mod armed_pad_commit_tests {
    use crate::crumbs::engine::*;
    use crate::crumbs::types::CrumbsCommand;

    fn render_pad_second_block(engine: &mut CrumbsEngine, pad: u8) -> Vec<f32> {
        engine.handle_command(CrumbsCommand::NoteOn {
            note: 36 + pad,
            velocity: 100,
        });
        let mut left = vec![0.0f32; 128];
        let mut right = vec![0.0f32; 128];
        engine.process_block(&mut left, &mut right);
        left.fill(0.0);
        right.fill(0.0);
        engine.process_block(&mut left, &mut right);
        engine.handle_command(CrumbsCommand::AllSoundOff);
        let mut drain_l = [0.0f32; 64];
        let mut drain_r = [0.0f32; 64];
        engine.process_block(&mut drain_l, &mut drain_r);
        left
    }

    fn peak(samples: &[f32]) -> f32 {
        samples.iter().fold(0.0f32, |acc, &s| acc.max(s.abs()))
    }

    #[test]
    fn manual_stop_assigns_take_to_armed_pad_while_preserving_other_pads() {
        let mut engine = CrumbsEngine::new(48_000.0);
        let pad1_sample = Arc::new(crate::crumbs::sample::SampleData::from_mono(
            vec![0.2f32; 4_800],
            48_000,
        ));
        let pad1_id = engine.add_sample(pad1_sample);
        engine.drum_mode_mut().set_pad_sample(1, pad1_id);

        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));
        engine.handle_command(CrumbsCommand::ArmRecording {
            threshold: 0.01,
            target_pad: 3,
            max_duration_secs: 10.0,
        });
        let take_left = vec![0.75f32; 1_024];
        let take_right = vec![0.75f32; 1_024];
        engine.process_record_input(&take_left, &take_right);
        engine.handle_command(CrumbsCommand::StopRecording);

        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Drum));

        let pad3_out = render_pad_second_block(&mut engine, 3);
        assert!(
            peak(&pad3_out) > 0.35,
            "committed take must play from armed pad 3 in Drum mode (peak={})",
            peak(&pad3_out)
        );

        let pad1_out = render_pad_second_block(&mut engine, 1);
        let pad1_peak = peak(&pad1_out);
        assert!(
            pad1_peak > 0.1 && pad1_peak < 0.3,
            "pad 1 must keep its prior sample (peak={pad1_peak})"
        );

        let pad0_out = render_pad_second_block(&mut engine, 0);
        assert_eq!(
            peak(&pad0_out),
            0.0,
            "unassigned pad 0 must stay silent when recording commits to pad 3"
        );
    }

    #[test]
    fn auto_commit_at_max_duration_assigns_take_to_armed_pad_while_preserving_other_pads() {
        let mut engine = CrumbsEngine::new(48_000.0);
        let default_sample = Arc::new(crate::crumbs::sample::SampleData::from_mono(
            vec![0.15f32; 4_800],
            48_000,
        ));
        let default_id = engine.add_sample(default_sample);
        engine.set_active_sample(default_id);

        let pad1_sample = Arc::new(crate::crumbs::sample::SampleData::from_mono(
            vec![0.25f32; 4_800],
            48_000,
        ));
        let pad1_id = engine.add_sample(pad1_sample);
        engine.drum_mode_mut().set_pad_sample(1, pad1_id);

        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));
        engine.handle_command(CrumbsCommand::ArmRecording {
            threshold: 0.01,
            target_pad: 2,
            max_duration_secs: 0.02, // 960 frames at 48 kHz
        });
        let take_left = vec![0.8f32; 2_048];
        let take_right = vec![0.8f32; 2_048];
        engine.process_record_input(&take_left, &take_right);
        assert_eq!(engine.record_state(), RecordState::Idle);

        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Drum));

        let pad2_out = render_pad_second_block(&mut engine, 2);
        assert!(
            peak(&pad2_out) > 0.35,
            "auto-committed take must play from armed pad 2 in Drum mode (peak={})",
            peak(&pad2_out)
        );

        let pad0_out = render_pad_second_block(&mut engine, 0);
        let pad0_peak = peak(&pad0_out);
        assert!(
            pad0_peak > 0.05 && pad0_peak < 0.25,
            "pad 0 default sample must not be clobbered by commit to pad 2 (peak={pad0_peak})"
        );

        let pad1_out = render_pad_second_block(&mut engine, 1);
        let pad1_peak = peak(&pad1_out);
        assert!(
            pad1_peak > 0.1 && pad1_peak < 0.35,
            "pad 1 must keep its prior sample (peak={pad1_peak})"
        );
    }

    #[test]
    fn empty_stop_preserves_prior_sample_on_armed_pad() {
        let mut engine = CrumbsEngine::new(48_000.0);
        let prior_sample = Arc::new(crate::crumbs::sample::SampleData::from_mono(
            vec![0.3f32; 4_800],
            48_000,
        ));
        let prior_id = engine.add_sample(prior_sample);
        engine.drum_mode_mut().set_pad_sample(3, prior_id);

        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));
        engine.handle_command(CrumbsCommand::ArmRecording {
            threshold: 0.5,
            target_pad: 3,
            max_duration_secs: 10.0,
        });
        let quiet = vec![0.05f32; 512];
        engine.process_record_input(&quiet, &quiet);
        engine.handle_command(CrumbsCommand::StopRecording);
        assert_eq!(engine.record_state(), RecordState::Idle);

        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Drum));
        let pad3_out = render_pad_second_block(&mut engine, 3);
        let pad3_peak = peak(&pad3_out);
        assert!(
            pad3_peak > 0.15 && pad3_peak < 0.4,
            "empty stop must preserve pad 3's prior sample (peak={pad3_peak})"
        );
    }
}
