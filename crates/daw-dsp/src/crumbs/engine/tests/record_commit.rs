//! Recording commit and handoff tests.

#[cfg(test)]
mod duplicate_commit_tests {
    use crate::crumbs::engine::*;
    use crate::crumbs::types::CrumbsCommand;

    fn arm(engine: &mut CrumbsEngine, max_duration_secs: f32) {
        engine.handle_command(CrumbsCommand::ArmRecording {
            threshold: 0.01,
            target_pad: 0,
            max_duration_secs,
        });
    }

    fn feed(engine: &mut CrumbsEngine, frames: usize) {
        let left = vec![0.5f32; frames];
        let right = vec![0.5f32; frames];
        engine.process_record_input(&left, &right);
    }

    /// Regression (PR #552 review): cloning at commit left the record
    /// buffers full, and the commit guards only on is_empty() — a second
    /// StopRecording re-committed the same take as a duplicate pool entry
    /// and re-hijacked active_sample_id (measured: pool count 2).
    #[test]
    fn double_stop_does_not_recommit_take() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        arm(&mut engine, 10.0);
        feed(&mut engine, 1000);
        engine.handle_command(CrumbsCommand::StopRecording);
        let first_id = engine.active_sample_id().expect("take 1 sets active");
        assert_eq!(engine.sample_pool().count(), 1);

        // User hits Stop again with no re-arm in between.
        engine.handle_command(CrumbsCommand::StopRecording);

        assert_eq!(
            engine.sample_pool().count(),
            1,
            "double stop duplicated the take"
        );
        assert_eq!(
            engine.active_sample_id(),
            Some(first_id),
            "double stop re-hijacked the active sample"
        );
        assert_eq!(engine.record_state(), RecordState::Idle);
    }

    /// Regression (PR #552 review): same duplicate-commit trigger via the
    /// auto-commit path — recording hits max_duration (auto-commit), then
    /// the StopRecording ending the user gesture must be a no-op.
    #[test]
    fn auto_commit_at_capacity_then_stop_does_not_recommit() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        arm(&mut engine, 0.01); // 441 frames at 44.1 kHz
        feed(&mut engine, 2000);

        // Capacity reached mid-input: auto-committed, back to Idle.
        assert_eq!(engine.record_state(), RecordState::Idle);
        assert_eq!(engine.sample_pool().count(), 1);
        let first_id = engine.active_sample_id().expect("auto-commit sets active");
        assert_eq!(
            engine.sample_pool().get(first_id).unwrap().meta.frame_count,
            441,
            "auto-commit must cap the take at record_max_samples"
        );

        engine.handle_command(CrumbsCommand::StopRecording);

        assert_eq!(
            engine.sample_pool().count(),
            1,
            "stop after auto-commit duplicated the take"
        );
        assert_eq!(engine.active_sample_id(), Some(first_id));
        assert_eq!(engine.record_state(), RecordState::Idle);
    }
}

#[cfg(test)]
mod commit_handoff_tests {
    use crate::crumbs::engine::*;
    use crate::crumbs::types::CrumbsCommand;
    use assert_no_alloc::assert_no_alloc;

    fn arm(engine: &mut CrumbsEngine) {
        arm_pad(engine, 0);
    }

    fn arm_pad(engine: &mut CrumbsEngine, target_pad: u8) {
        engine.handle_command(CrumbsCommand::ArmRecording {
            threshold: 0.01,
            target_pad,
            max_duration_secs: 10.0,
        });
    }

    /// The RT commit path in handoff mode: arm, feed, stop, and the O(1)
    /// take retrieval must perform ZERO allocations (the ~21 MB clone moves
    /// to the command side), and the pool/active sample must be untouched
    /// until the command side mirrors the take back.
    #[test]
    fn handoff_commit_does_no_rt_alloc_and_defers_pool_insert() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.enable_commit_handoff();
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        let left = vec![0.5f32; 256];
        let right = vec![0.5f32; 256];
        let mut pending = None;

        assert_no_alloc(|| {
            arm_pad(&mut engine, 3);
            engine.process_record_input(&left, &right);
            engine.handle_command(CrumbsCommand::StopRecording);
            pending = engine.take_pending_commit();
        });

        assert_eq!(engine.record_state(), RecordState::Idle);
        assert_eq!(
            engine.sample_pool().count(),
            0,
            "handoff commit must not insert into the pool on the RT thread"
        );
        assert_eq!(engine.active_sample_id(), None);

        let PendingRecordCommit {
            left: take_left,
            right: take_right,
            target_pad,
        } = pending.expect("take handed off in O(1)");
        assert_eq!(target_pad, 3);
        assert_eq!(take_left.len(), 256);
        assert_eq!(take_right.len(), 256);
        assert!(take_left.iter().all(|&s| (s - 0.5).abs() < 1.0e-6));

        let sample = std::sync::Arc::new(crate::crumbs::sample::SampleData::from_stereo(
            take_left, take_right, 44100,
        ));
        assert_no_alloc(|| {
            engine.handle_command(CrumbsCommand::AddSample {
                id: 1,
                data: sample,
            });
            engine.handle_command(CrumbsCommand::AssignRecordedSample {
                pad_index: target_pad,
                sample_id: 1,
            });
        });
        assert_eq!(
            engine.drum_mode_mut().get_pad(3).unwrap().sample_id,
            Some(1)
        );
    }

    /// Once-per-take across cycles: the command side returns the emptied
    /// buffers, the next arm adopts them, and repeated takes keep working —
    /// the only way multi-hundred-frame takes fit is if the recycled pair
    /// kept its pre-allocated capacity (no RT re-allocation anywhere).
    #[test]
    fn handoff_repeated_takes_recycle_buffers_and_keep_semantics() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.enable_commit_handoff();
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        let left = vec![0.5f32; 1500];
        let right = vec![0.5f32; 1500];

        for take in 1..=3usize {
            let frames = 500 * take;
            arm(&mut engine);
            assert_eq!(
                engine.record_state(),
                RecordState::Armed,
                "take {take}: arm refused — recycled buffers were not adopted"
            );
            engine.process_record_input(&left[..frames], &right[..frames]);
            engine.handle_command(CrumbsCommand::StopRecording);

            let PendingRecordCommit {
                left: mut take_left,
                right: mut take_right,
                target_pad,
            } = engine
                .take_pending_commit()
                .unwrap_or_else(|| panic!("take {take} handed off"));
            assert_eq!(take_left.len(), frames, "take {take} frame count");

            // Simulate the command side: clone into SampleData (off-RT in
            // production), mirror via commands, recycle the emptied pair.
            let sample = std::sync::Arc::new(crate::crumbs::sample::SampleData::from_stereo(
                take_left.clone(),
                take_right.clone(),
                44100,
            ));
            let id = take as u32;
            engine.handle_command(CrumbsCommand::AddSample { id, data: sample });
            engine.handle_command(CrumbsCommand::AssignRecordedSample {
                pad_index: target_pad,
                sample_id: id,
            });
            take_left.clear();
            take_right.clear();
            engine.return_record_buffers(take_left, take_right);

            assert_eq!(engine.sample_pool().count(), take);
            assert_eq!(engine.active_sample_id(), Some(id));
            assert_eq!(
                engine.sample_pool().get(id).unwrap().meta.frame_count as usize,
                frames
            );
        }
    }

    /// Arm between commit and buffer recycle must refuse safely (no RT
    /// allocation, no artifact take) instead of clamping max samples to 0.
    #[test]
    fn handoff_arm_without_recycled_buffers_is_refused_safely() {
        let mut engine = CrumbsEngine::new(44100.0);
        engine.enable_commit_handoff();
        engine.handle_command(CrumbsCommand::SetMode(CrumbsMode::Record));

        let left = vec![0.5f32; 256];
        let right = vec![0.5f32; 256];
        arm(&mut engine);
        engine.process_record_input(&left, &right);
        engine.handle_command(CrumbsCommand::StopRecording);
        let _pending = engine.take_pending_commit().expect("first take handed off");

        // Buffers still checked out: arm must no-op.
        arm(&mut engine);
        assert_eq!(
            engine.record_state(),
            RecordState::Idle,
            "arm without take buffers must be refused, not clamped to 0"
        );

        // A stop right after produces nothing (empty-buffer guard).
        engine.handle_command(CrumbsCommand::StopRecording);
        assert!(engine.take_pending_commit().is_none());
        assert_eq!(engine.sample_pool().count(), 0);

        // Once the pair is recycled the next arm works again.
        engine.return_record_buffers(
            Vec::with_capacity((60.0 * 44100.0) as usize),
            Vec::with_capacity((60.0 * 44100.0) as usize),
        );
        arm(&mut engine);
        assert_eq!(engine.record_state(), RecordState::Armed);
    }
}
