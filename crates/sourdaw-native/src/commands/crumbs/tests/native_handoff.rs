//! Native take handoff assigned to the armed pad, and deferred pad mirror
//! retries across a partially full ring.

use super::support::*;
use super::*;

#[test]
fn native_handoff_manual_stop_assigns_take_to_armed_pad_and_preserves_other_pads() {
    let mut f = NativeFixture::new(false);
    splice_sampler_strip(&mut f, "sampler");
    {
        let mut instances = f.state.instances.lock().unwrap();
        let instance = instances.get_mut("sampler").unwrap();
        let loaded = Arc::new(SampleData::from_mono(vec![0.15; 48_000], 48_000));
        instance.samples.insert(1, Arc::clone(&loaded));
        instance.next_sample_id = 2;
        instance
            .send(CrumbsCommand::AddSample {
                id: 1,
                data: loaded,
            })
            .unwrap();
        instance.send(CrumbsCommand::SetActiveSample(1)).unwrap();
    }
    f.driver.render(128).unwrap();

    let token = f.arm_pad("sampler", 0.1, 3, 1.0);
    f.feed(0.75);
    for _ in 0..4 {
        f.driver.render(128).unwrap();
    }
    f.events.wait(&token, "recording");
    f.stop("sampler", &token);
    f.events.wait(&token, "completed");

    crate::block_on_test(set_crumbs_mode("sampler".into(), "drum".into(), &f.state)).unwrap();
    f.driver.render(128).unwrap();

    let pad3_peak = audition_pad_left_peak(&mut f, "sampler", 3);
    assert!(
        pad3_peak > 0.35,
        "committed take must play from armed pad 3 in Drum mode (peak={pad3_peak})"
    );

    let pad0_peak = audition_pad_left_peak(&mut f, "sampler", 0);
    assert!(
        pad0_peak > 0.04 && pad0_peak < 0.14,
        "pad 0 default sample must not be clobbered by commit to pad 3 (peak={pad0_peak})"
    );

    let pad2_peak = audition_pad_left_peak(&mut f, "sampler", 2);
    assert_eq!(
        pad2_peak, 0.0,
        "unassigned pad 2 must remain silent after commit to pad 3"
    );
}

#[test]
fn native_handoff_auto_completion_assigns_take_to_armed_pad() {
    let mut f = NativeFixture::new(false);
    splice_sampler_strip(&mut f, "sampler");
    {
        let mut instances = f.state.instances.lock().unwrap();
        let instance = instances.get_mut("sampler").unwrap();
        let loaded = Arc::new(SampleData::from_mono(vec![0.15; 48_000], 48_000));
        instance.samples.insert(1, Arc::clone(&loaded));
        instance.next_sample_id = 2;
        instance
            .send(CrumbsCommand::AddSample {
                id: 1,
                data: loaded,
            })
            .unwrap();
        instance.send(CrumbsCommand::SetActiveSample(1)).unwrap();
    }
    f.driver.render(128).unwrap();

    let token = f.arm_pad("sampler", 0.1, 2, 0.02);
    f.feed(0.8);
    for _ in 0..8 {
        f.driver.render(128).unwrap();
    }
    f.events.wait(&token, "completed");

    crate::block_on_test(set_crumbs_mode("sampler".into(), "drum".into(), &f.state)).unwrap();
    f.driver.render(128).unwrap();

    let pad2_peak = audition_pad_left_peak(&mut f, "sampler", 2);
    assert!(
        pad2_peak > 0.35,
        "auto-completed take must play from armed pad 2 in Drum mode (peak={pad2_peak})"
    );

    let pad0_peak = audition_pad_left_peak(&mut f, "sampler", 0);
    assert!(
        pad0_peak > 0.04 && pad0_peak < 0.14,
        "pad 0 default sample must not be clobbered by auto-commit to pad 2 (peak={pad0_peak})"
    );
}

#[test]
fn native_handoff_empty_stop_preserves_prior_pad_assignment() {
    let mut f = NativeFixture::new(false);
    splice_sampler_strip(&mut f, "sampler");

    let first = f.arm_pad("sampler", 0.1, 3, 1.0);
    f.feed(0.35);
    for _ in 0..4 {
        f.driver.render(128).unwrap();
    }
    f.events.wait(&first, "recording");
    f.stop("sampler", &first);
    f.events.wait(&first, "completed");

    let second = f.arm_pad("sampler", 0.9, 3, 1.0);
    f.feed(0.1);
    f.events.wait(&second, "waiting");
    f.stop("sampler", &second);
    f.events.wait(&second, "cancelled");

    crate::block_on_test(set_crumbs_mode("sampler".into(), "drum".into(), &f.state)).unwrap();
    f.driver.render(128).unwrap();

    let pad3_peak = audition_pad_left_peak(&mut f, "sampler", 3);
    assert!(
        pad3_peak > 0.12 && pad3_peak < 0.28,
        "empty stop must preserve pad 3's prior committed take (peak={pad3_peak})"
    );
}

#[test]
fn deferred_pad_mirror_retains_target_pad_across_partial_ring_retries() {
    let sample = Arc::new(SampleData::from_stereo(
        vec![0.25f32; 32],
        vec![0.25f32; 32],
        48_000,
    ));

    // 1. Drain path with 1 free slot (AddSample lands, AssignRecordedSample fails)
    let (mut instance, mut commit_tx, _recycle_rx, mut cmd_rx) = instance_with_rings();
    fill_command_ring(&mut instance);
    cmd_rx.pop().expect("free one slot");
    commit_tx
        .push(PendingRecordingCommit {
            left: vec![0.4f32; 32],
            right: vec![0.4f32; 32],
            sample_rate: 48_000,
            target_pad: 5,
        })
        .unwrap();
    drain_pending_recording_commits(&mut instance);
    assert_eq!(instance.pending_mirror.len(), 1);
    assert_eq!(instance.pending_mirror[0].target_pad, Some(5));

    while cmd_rx.pop().is_ok() {}
    drain_pending_recording_commits(&mut instance);
    assert!(instance.pending_mirror.is_empty());
    let mut drain_cmds = Vec::new();
    while let Ok(cmd) = cmd_rx.pop() {
        drain_cmds.push(cmd);
    }
    assert!(matches!(
        drain_cmds.last(),
        Some(CrumbsCommand::AssignRecordedSample {
            pad_index: 5,
            sample_id: 1
        })
    ));

    // 2. NativeTakeCompletion's retry_one_mirror path with full ring, then 1 free slot, then empty ring
    let (mut instance, _commit_tx, _recycle_rx, mut cmd_rx) = instance_with_rings();
    fill_command_ring(&mut instance);
    instance.pending_mirror.push(PendingSampleMirror {
        id: 9,
        data: Arc::clone(&sample),
        target_pad: Some(6),
    });
    retry_one_mirror(&mut instance);
    assert_eq!(instance.pending_mirror.len(), 1);

    cmd_rx.pop().expect("free one slot");
    retry_one_mirror(&mut instance);
    assert_eq!(
        instance.pending_mirror.len(),
        1,
        "retry_one_mirror must retain entry when AddSample fits but AssignRecordedSample fails"
    );
    assert_eq!(instance.pending_mirror[0].target_pad, Some(6));

    while cmd_rx.pop().is_ok() {}
    retry_one_mirror(&mut instance);
    assert!(instance.pending_mirror.is_empty());
    let mut retry_cmds = Vec::new();
    while let Ok(cmd) = cmd_rx.pop() {
        retry_cmds.push(cmd);
    }
    assert!(matches!(
        retry_cmds.as_slice(),
        [
            CrumbsCommand::AddSample { id: 9, .. },
            CrumbsCommand::AssignRecordedSample {
                pad_index: 6,
                sample_id: 9
            }
        ]
    ));
}
