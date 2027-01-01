use super::support::*;

#[test]
fn crossfade_time_preserves_settled_held_note_layers() {
    for cc1 in [0, 127] {
        let mut changed = two_velocity_layer_engine();
        let mut control = two_velocity_layer_engine();
        for engine in [&mut changed, &mut control] {
            engine.set_param("expression_dynamic_crossfade_time", 0.1);
            engine.handle_cc(1, cc1);
            render_frames_in_blocks(engine, 48_000, 128);
            engine.note_on(60, 32);
            render(engine, 75);
        }
        let before = changed.expression.crossfader.current_cc1();
        changed.set_param("expression_dynamic_crossfade_time", 0.2);
        assert_eq!(changed.expression.crossfader.current_cc1(), before);
        assert_eq!(
            changed.expression.crossfader.cc1_target(),
            control.expression.crossfader.cc1_target()
        );
        let actual = render(&mut changed, 75);
        let expected = render(&mut control, 75);
        assert_eq!(changed.active_voice_count(), 1);
        assert!(rms(&actual) > 1e-3);
        let error: f32 = actual
            .iter()
            .zip(&expected)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0, f32::max);
        assert!(
            error < 1e-4,
            "held layer changed at CC1 {cc1}: peak error {error}"
        );
    }
}

#[test]
fn crossfade_time_preserves_inflight_target_and_uses_new_time_constant() {
    for block in [64, 128, 512] {
        for repeat in [false, true] {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.expression.crossfader.curve = CcCurve::Linear;
            engine.handle_cc(1, 0);
            render_frames_in_blocks(&mut engine, 48_000, block);
            engine.handle_cc(1, 127);
            render_frames_in_blocks(&mut engine, 4_800, block);
            let before = engine.expression.crossfader.current_cc1();
            assert!(before > 0.6 && before < 0.65, "initial step: {before}");
            engine.set_param("expression_dynamic_crossfade_time", 0.2);
            assert_eq!(engine.expression.crossfader.current_cc1(), before);
            assert_eq!(engine.expression.crossfader.cc1_target(), 1.0);
            assert!(matches!(
                engine.expression.crossfader.curve,
                CcCurve::Linear
            ));
            let mut remaining = 9_600;
            while remaining > 0 {
                let frames = block.min(remaining);
                if repeat {
                    engine.set_param("expression_dynamic_crossfade_time", 0.2);
                }
                render_frames_in_blocks(&mut engine, frames, block);
                remaining -= frames;
            }
            let expected = 1.0 - (1.0 - before) * (-1.0_f32).exp();
            let actual = engine.expression.crossfader.current_cc1();
            assert!(
                (actual - expected).abs() < 1e-4,
                "block {block}, repeat {repeat}: {actual} vs {expected}"
            );
        }
    }
}

/// Drive a 512-frame timeline that steps CC1 and CC11 at `change_frame`,
/// in whole `quantum`-sized quanta through the segmented span API. The
/// target change lands at the span boundary inside the quantum that
/// contains `change_frame`.
fn mid_quantum_timeline_state(quantum: usize, change_frame: usize) -> (f32, f32) {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.handle_cc(1, 127);
    engine.expression.crossfader.reset_cc1_step(0.0);
    let mut left = [0.0_f32; 512];
    let mut right = [0.0_f32; 512];
    let mut at = 0usize;
    while at < 512 {
        assert!(engine.begin_render_quantum(quantum));
        let end = at + quantum;
        let split = if at < change_frame && change_frame < end {
            change_frame
        } else {
            end
        };
        let first = split - at;
        if first > 0 {
            assert!(engine.process_render_span(&mut left[..first], &mut right[..first]));
        }
        if split == change_frame {
            engine.handle_cc(1, 0);
            engine.handle_cc(11, 0);
            let rest = end - split;
            if rest > 0 {
                assert!(engine.process_render_span(&mut left[..rest], &mut right[..rest]));
            }
        }
        at = end;
    }
    (
        engine.expression.crossfader.current_cc1(),
        engine.expression.cc11_gain.current,
    )
}

/// CC11 has a declared 0.02 s one-pole time constant. One tau after a
/// 127→0 step the gain is e^-1; 0.1 s (five tau) leaves e^-5. The old
/// once-per-quantum tick took 0.1 % per 128-frame quantum instead.
#[test]
fn cc11_expression_smoothing_follows_its_declared_seconds() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.handle_cc(11, 0);
    render_frames_in_blocks(&mut engine, 960, 960);
    let after_one_tau = engine.expression.cc11_gain.current;
    assert!(
        (after_one_tau - (-1.0_f32).exp()).abs() < 1e-4,
        "after one 0.02 s tau the CC11 gain must be e^-1, got {after_one_tau}"
    );

    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.handle_cc(11, 0);
    render_frames_in_blocks(&mut engine, 4800, 128);
    let after_five_taus = engine.expression.cc11_gain.current;
    assert!(
        (after_five_taus - (-5.0_f32).exp()).abs() < 1e-4,
        "after 0.1 s (five 0.02 s taus) CC11 127→0 must be e^-5, got {after_five_taus}"
    );
}

/// CC1 has a declared 0.1 s dynamic-crossfade time constant. One tau
/// after a step from the default 0.5 the smoothed position is 63.2 % of
/// the way to the S-curved target, and the equal-power layer weights
/// must follow that smoothed position.
#[test]
fn cc1_crossfade_smoothing_follows_its_declared_seconds() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.handle_cc(1, 127);
    render_frames_in_blocks(&mut engine, 4800, 128);
    let cc1 = engine.expression.crossfader.current_cc1();
    let expected = 0.5 + 0.5 * (1.0 - (-1.0_f32).exp());
    assert!(
        (cc1 - expected).abs() < 1e-3,
        "after one 0.1 s tau CC1 must be 63.2 % of its step, expected {expected}, got {cc1}"
    );
    let (primary, secondary) =
        crate::levain::expression::dynamic_layer_gains(cc1, 31.5 / 127.0, 95.5 / 127.0);
    assert!(
        (primary * primary + secondary * secondary - 1.0).abs() < 1e-4,
        "the weights must stay equal-power: {primary}, {secondary}"
    );
    assert!(
        (secondary - (cc1 * std::f32::consts::FRAC_PI_2).sin()).abs() < 1e-4,
        "the higher layer's weight must follow the smoothed CC1: {secondary} at {cc1}"
    );
}

/// The same elapsed time must leave the same smoother state whether it
/// was rendered as 64-, 128- or 512-frame blocks (or as those segmented
/// quantum sizes).
#[test]
fn smoother_state_is_the_same_for_64_128_and_512_frame_spans() {
    fn state_after_blocks(block: usize) -> (f32, f32) {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(1, 127);
        engine.handle_cc(11, 0);
        render_frames_in_blocks(&mut engine, 4608, block);
        (
            engine.expression.crossfader.current_cc1(),
            engine.expression.cc11_gain.current,
        )
    }
    fn state_after_quanta(quantum: usize) -> (f32, f32) {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(1, 127);
        engine.handle_cc(11, 0);
        let mut left = [0.0_f32; 512];
        let mut right = [0.0_f32; 512];
        let mut rendered = 0usize;
        while rendered < 4608 {
            assert!(engine.begin_render_quantum(quantum));
            assert!(engine.process_render_span(&mut left[..quantum], &mut right[..quantum]));
            rendered += quantum;
        }
        (
            engine.expression.crossfader.current_cc1(),
            engine.expression.cc11_gain.current,
        )
    }

    let expected_cc1 = 0.5 + 0.5 * (1.0 - (-(4608.0_f32) / 4800.0).exp());
    let expected_cc11 = (-(4608.0_f32) / 960.0).exp();
    let after_64 = state_after_blocks(64);
    for span in [64usize, 128, 512] {
        for (label, state) in [
            ("process_block", state_after_blocks(span)),
            ("segmented", state_after_quanta(span)),
        ] {
            assert!(
                (state.0 - after_64.0).abs() < 1e-4,
                "{label} {span}-frame spans: CC1 state {} differs from 64-frame spans {}",
                state.0,
                after_64.0
            );
            assert!(
                (state.1 - after_64.1).abs() < 1e-4,
                "{label} {span}-frame spans: CC11 state {} differs from 64-frame spans {}",
                state.1,
                after_64.1
            );
            assert!((state.0 - expected_cc1).abs() < 1e-3);
            assert!((state.1 - expected_cc11).abs() < 1e-4);
        }
    }
    assert!((after_64.0 - expected_cc1).abs() < 1e-3);
    assert!((after_64.1 - expected_cc11).abs() < 1e-4);
}

/// A target change in the middle of a quantum advances from the state
/// the elapsed frames already reached: 100 frames toward the old target,
/// then 412 toward the new one. It must not replay the quantum from its
/// start, and it must give the same state at every quantum size. Frame
/// 100 is interior to 64-, 128-, 256- and 512-frame quanta, so every size
/// takes the mid-quantum anchor branch.
#[test]
fn mid_quantum_cc_changes_advance_over_elapsed_frames_once() {
    let change_frame = 100usize;
    let before = (-(change_frame as f32) / 4800.0).exp();
    let after = (-((512 - change_frame) as f32) / 4800.0).exp();
    let expected_cc1 = (1.0 - before) * after;
    let expected_cc11 = (-((512 - change_frame) as f32) / 960.0).exp();

    let state_512 = mid_quantum_timeline_state(512, change_frame);
    assert!(
        (state_512.0 - expected_cc1).abs() < 1e-4,
        "mid-quantum CC1 step must continue from the elapsed state: expected \
         {expected_cc1}, got {}",
        state_512.0
    );
    assert!(
        (state_512.1 - expected_cc11).abs() < 1e-4,
        "mid-quantum CC11 step must continue from the elapsed state: expected \
         {expected_cc11}, got {}",
        state_512.1
    );
    for quantum in [64usize, 128, 256] {
        let state = mid_quantum_timeline_state(quantum, change_frame);
        assert!(
            (state.0 - state_512.0).abs() < 1e-4,
            "CC1 after the same mid-timeline change differs between {quantum}-frame and \
             512-frame quanta: {} vs {}",
            state.0,
            state_512.0
        );
        assert!(
            (state.1 - state_512.1).abs() < 1e-4,
            "CC11 after the same mid-timeline change differs between {quantum}-frame and \
             512-frame quanta: {} vs {}",
            state.1,
            state_512.1
        );
    }
}

/// Several target changes inside one quantum must telescope: the same
/// timeline driven as aligned `process_block` spans gives the same state.
#[test]
fn repeated_mid_quantum_cc_changes_keep_the_elapsed_time_state() {
    let mut segmented = LevainEngine::new(SAMPLE_RATE, 8);
    segmented.handle_cc(1, 127);
    segmented.expression.crossfader.reset_cc1_step(0.0);
    assert!(segmented.begin_render_quantum(512));
    let mut left = [0.0_f32; 512];
    let mut right = [0.0_f32; 512];
    let mut rendered = 0usize;
    for (span, cc1, cc11) in [
        (100usize, None, None),
        (100, Some(0), Some(0)),
        (100, Some(127), Some(127)),
        (100, Some(0), Some(0)),
        (112, None, None),
    ] {
        if let Some(value) = cc1 {
            segmented.handle_cc(1, value);
        }
        if let Some(value) = cc11 {
            segmented.handle_cc(11, value);
        }
        assert!(segmented.process_render_span(
            &mut left[rendered..rendered + span],
            &mut right[rendered..rendered + span]
        ));
        rendered += span;
    }
    assert_eq!(rendered, 512);

    let mut blocks = LevainEngine::new(SAMPLE_RATE, 8);
    blocks.handle_cc(1, 127);
    blocks.expression.crossfader.reset_cc1_step(0.0);
    let mut offset = 0usize;
    for (span, cc1, cc11) in [
        (100usize, None, None),
        (100, Some(0), Some(0)),
        (100, Some(127), Some(127)),
        (100, Some(0), Some(0)),
        (112, None, None),
    ] {
        if let Some(value) = cc1 {
            blocks.handle_cc(1, value);
        }
        if let Some(value) = cc11 {
            blocks.handle_cc(11, value);
        }
        blocks.process_block(
            &mut left[offset..offset + span],
            &mut right[offset..offset + span],
            &[],
        );
        offset += span;
    }
    assert_eq!(offset, 512);

    let segmented_state = (
        segmented.expression.crossfader.current_cc1(),
        segmented.expression.cc11_gain.current,
    );
    let block_state = (
        blocks.expression.crossfader.current_cc1(),
        blocks.expression.cc11_gain.current,
    );
    assert!(
        (segmented_state.0 - block_state.0).abs() < 1e-4,
        "three CC1 changes in one 512 quantum must telescope to the aligned-block state:              {} vs {}",
        segmented_state.0,
        block_state.0
    );
    assert!(
        (segmented_state.1 - block_state.1).abs() < 1e-4,
        "three CC11 changes in one 512 quantum must telescope to the aligned-block state:              {} vs {}",
        segmented_state.1,
        block_state.1
    );
}
