//! Audio-thread parameter delivery for the native Crumbs sampler slot.

use super::support::*;
use super::*;
use daw_dsp::crumbs::types::CrumbsParam;
use daw_engine::timeline::DEVICE_PARAM_QUEUE_CAPACITY;
use std::collections::BTreeSet;

fn render_with_events(
    slot: &mut CrumbsPluginSlot,
    frames: usize,
    events: &[MidiNoteEvent],
) -> Vec<f32> {
    let mut left = vec![0.0f32; frames];
    let mut right = vec![0.0f32; frames];
    slot.process_with_events(
        &mut left,
        &mut right,
        frames,
        events,
        &TransportState::default(),
    );
    left
}

#[test]
fn crumbs_param_id_round_trips_every_variant_and_rejects_out_of_range() {
    let all_params = [
        CrumbsParam::MasterGain,
        CrumbsParam::Attack,
        CrumbsParam::Hold,
        CrumbsParam::Decay,
        CrumbsParam::Sustain,
        CrumbsParam::Release,
        CrumbsParam::FilterCutoff,
        CrumbsParam::FilterResonance,
        CrumbsParam::FilterType,
        CrumbsParam::LoopMode,
        CrumbsParam::LoopStart,
        CrumbsParam::LoopEnd,
        CrumbsParam::LoopCrossfade,
        CrumbsParam::PlaybackMode,
        CrumbsParam::RootNote,
        CrumbsParam::Tune,
        CrumbsParam::Pan,
        CrumbsParam::StackCount,
        CrumbsParam::DetuneSpread,
        CrumbsParam::StackSpread,
    ];

    let mut ids = BTreeSet::new();
    for param in all_params {
        let id = crumbs_param_to_id(param);
        assert!(ids.insert(id), "duplicate id {id} for {param:?}");
        assert_eq!(crumbs_param_from_id(id), Some(param));
    }
    assert_eq!(ids.len(), 20);
    assert_eq!(crumbs_param_from_id(20), None);
    assert_eq!(crumbs_param_from_id(u32::MAX), None);
}

fn queue_long_sample(tx: &mut CrumbsCommandSender, frames: usize) {
    use daw_dsp::crumbs::sample::SampleData;

    tx.push(CrumbsCommand::AddSample {
        id: 1,
        data: Arc::new(SampleData::from_mono(vec![0.1; frames], 48_000)),
    })
    .unwrap();
    tx.push(CrumbsCommand::SetActiveSample(1)).unwrap();
}

#[test]
fn crumbs_slot_applies_mid_block_master_gain_automation_at_sample_offset() {
    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    queue_long_sample(&mut tx, 16_000);
    tx.push(CrumbsCommand::SetParam {
        param: CrumbsParam::Attack,
        value: 0.0,
    })
    .unwrap();

    let warmup = render_with_events(&mut slot, 128, &[engine_note(60, 100, 0, true, 0)]);
    assert!(
        warmup[64].abs() > 0.01,
        "warm-up voice must be audible before mid-block drop"
    );

    assert!(slot.apply_parameter_on_audio_thread(
        crumbs_param_to_id(CrumbsParam::MasterGain),
        0.0,
        64,
    ));
    let automated = render_with_events(&mut slot, 128, &[]);

    assert!(
        automated[..64].iter().all(|&sample| sample.abs() > 0.01),
        "samples before offset 64 must remain at full steady level"
    );
    assert!(
        (automated[0] - automated[63]).abs() < 1e-6,
        "gain before offset 64 must remain steady"
    );
    assert!(
        automated[127].abs() < automated[63].abs(),
        "MasterGain=0.0 at offset 64 must attenuate subsequent samples"
    );

    let mut settled = Vec::new();
    for _ in 0..40 {
        settled = render_with_events(&mut slot, 128, &[]);
    }
    assert!(
        settled.last().copied().unwrap_or(1.0).abs() < 1e-3,
        "MasterGain=0.0 must decay the sounding voice to near-silence"
    );
}

#[test]
fn crumbs_slot_applies_same_offset_parameter_before_note_on() {
    let render_with_attack_at_32 = |attack_secs: f64| {
        let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
        queue_a_loaded_sample(&mut tx);
        tx.push(CrumbsCommand::SetParam {
            param: CrumbsParam::Attack,
            value: 0.0,
        })
        .unwrap();
        assert!(slot.apply_parameter_on_audio_thread(
            crumbs_param_to_id(CrumbsParam::Attack),
            attack_secs,
            32,
        ));
        render_with_events(&mut slot, 128, &[engine_note(60, 100, 0, true, 32)])
    };

    let fast_attack = render_with_attack_at_32(0.0);
    let slow_attack = render_with_attack_at_32(1.0);

    assert!(
        fast_attack[..32].iter().all(|&s| s == 0.0) && slow_attack[..32].iter().all(|&s| s == 0.0),
        "samples before offset 32 must be silent"
    );
    assert!(
        fast_attack[35].abs() > 0.01,
        "note-on at offset 32 with Attack=0.0 must sound immediately"
    );
    assert!(
        slow_attack[35].abs() < fast_attack[35].abs() * 0.1,
        "Attack=1.0 at offset 32 must take effect before NoteOn at offset 32"
    );

    let render_with_gain_at_32 = |gain: f64| {
        let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
        queue_long_sample(&mut tx, 16_000);
        tx.push(CrumbsCommand::SetParam {
            param: CrumbsParam::Attack,
            value: 0.0,
        })
        .unwrap();
        assert!(slot.apply_parameter_on_audio_thread(
            crumbs_param_to_id(CrumbsParam::MasterGain),
            gain,
            32,
        ));
        let first = render_with_events(&mut slot, 128, &[engine_note(60, 100, 0, true, 32)]);
        let mut tail = first.clone();
        for _ in 0..50 {
            tail = render_with_events(&mut slot, 128, &[]);
        }
        (first, tail)
    };

    let (unmuted_first, unmuted_tail) = render_with_gain_at_32(1.0);
    let (muted_first, muted_tail) = render_with_gain_at_32(0.0);
    assert!(unmuted_first[..32].iter().all(|&s| s == 0.0));
    assert!(unmuted_first[32..].iter().any(|&s| s.abs() > 0.01));
    assert!(muted_first[..32].iter().all(|&s| s == 0.0));
    assert!(unmuted_tail.iter().map(|s| s.abs()).fold(0.0_f32, f32::max) > 0.01);
    assert!(muted_tail.last().copied().unwrap_or(1.0).abs() < 1e-3);
}

#[test]
fn crumbs_slot_refuses_unknown_non_finite_and_over_capacity_audio_thread_writes() {
    let (mut slot, _tx, _commit, _recycle) = crumbs_slot_with_rings();
    let master_gain_id = crumbs_param_to_id(CrumbsParam::MasterGain);

    assert!(!slot.apply_parameter_on_audio_thread(20, 0.5, 0));
    assert!(!slot.apply_parameter_on_audio_thread(u32::MAX, 0.5, 0));

    assert!(!slot.apply_parameter_on_audio_thread(master_gain_id, f64::NAN, 0));
    assert!(!slot.apply_parameter_on_audio_thread(master_gain_id, f64::INFINITY, 0));
    assert!(!slot.apply_parameter_on_audio_thread(master_gain_id, f64::NEG_INFINITY, 0));

    for i in 0..DEVICE_PARAM_QUEUE_CAPACITY {
        assert!(
            slot.apply_parameter_on_audio_thread(master_gain_id, 0.5, i as u32),
            "slot {i} within capacity must be accepted"
        );
    }
    assert!(
        !slot.apply_parameter_on_audio_thread(master_gain_id, 0.5, 0),
        "write past DEVICE_PARAM_QUEUE_CAPACITY must be refused"
    );

    render_block(&mut slot, 128);
    assert!(
        slot.apply_parameter_on_audio_thread(master_gain_id, 0.75, 0),
        "capacity must be reusable after a process block drains the pending writes"
    );
}

#[cfg(debug_assertions)]
#[test]
fn crumbs_slot_audio_thread_parameter_delivery_never_allocates() {
    let (mut slot, mut tx, _commit, _recycle) = crumbs_slot_with_rings();
    queue_a_loaded_sample(&mut tx);
    tx.push(CrumbsCommand::SetParam {
        param: CrumbsParam::Attack,
        value: 0.0,
    })
    .unwrap();
    let warmup = render_with_events(&mut slot, 128, &[engine_note(60, 100, 0, true, 0)]);
    assert!(warmup.iter().any(|&s| s.abs() > 0.01));

    let filter_id = crumbs_param_to_id(CrumbsParam::FilterCutoff);
    let mut left = [0.0f32; 128];
    let mut right = [0.0f32; 128];
    let events = [engine_note(62, 100, 0, true, 96)];
    let transport = TransportState::default();

    assert_no_alloc::assert_no_alloc(|| {
        assert!(slot.apply_parameter_on_audio_thread(filter_id, 1200.0, 64));
        slot.process_with_events(&mut left, &mut right, 128, &events, &transport);
    });

    assert!(
        left.iter().any(|&s| s.abs() > 0.01),
        "rendered block must produce audible output"
    );
}
