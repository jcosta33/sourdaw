use super::super::OnePoleSmoother;

#[test]
fn one_pole_advance_steps_by_elapsed_frames_and_its_declared_tau() {
    let mut smoother = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
    smoother.set_target(1.0);
    smoother.advance(4_800);
    assert!(
        (smoother.current - (1.0 - (-1.0_f32).exp())).abs() < 1e-5,
        "one 0.1 s tau must move 63.2 %, got {}",
        smoother.current
    );

    let mut split = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
    split.set_target(1.0);
    for _ in 0..36 {
        split.advance(128);
    }
    let mut whole = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
    whole.set_target(1.0);
    whole.advance(4_608);
    assert!(
        (split.current - whole.current).abs() < 1e-5,
        "36 × 128 frames ({}) must equal one 4608-frame span ({})",
        split.current,
        whole.current
    );

    let mut per_sample = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
    per_sample.set_target(1.0);
    for _ in 0..128 {
        per_sample.tick();
    }
    let mut per_block = OnePoleSmoother::new(0.0, 0.1, 48_000.0);
    per_block.set_target(1.0);
    per_block.advance(128);
    assert!(
        (per_sample.current - per_block.current).abs() < 1e-5,
        "tick is advance(1): 128 ticks ({}) vs one 128-frame advance ({})",
        per_sample.current,
        per_block.current
    );

    let mut immediate = OnePoleSmoother::new(0.0, 0.0, 48_000.0);
    immediate.set_target(1.0);
    assert_eq!(immediate.advance(16), 1.0);
}
