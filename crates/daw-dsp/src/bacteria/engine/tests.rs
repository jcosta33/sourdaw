use super::test_support::{noise_block, SAMPLE_RATE};
use super::*;

/// An engine-level `reset` must hand the next block silence, whatever the
/// bands were holding. Every stage with signal memory is engaged at once —
/// the oversampled Smudge window, the filter, chorus, phaser, granular
/// buffer, spectral window, frequency shifter's all-pass network, the
/// lo-fi codec frame and the convolution buffer — loud noise is run
/// through long enough to fill all of them, and the block after the reset
/// is fed silence. Anything that comes out is stale state a program
/// change or an engine re-init should have dropped.
#[test]
fn resetting_the_engine_leaves_the_next_block_silent() {
    const BLOCK: usize = 4_096;

    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 2.0);
    engine.set_param("distortionEnabled", 1.0);
    engine.set_param("distortionMode", 7.0); // Smudge — overlap-add window
    engine.set_param("drive", 12.0);
    engine.set_param("oversampling", 8.0);
    engine.set_param("filterEnabled", 1.0);
    engine.set_param("chorusEnabled", 1.0);
    engine.set_param("phaserEnabled", 1.0);
    engine.set_param("granularEnabled", 1.0);
    engine.set_param("spectralEnabled", 1.0);
    engine.set_param("freqShiftEnabled", 1.0);
    engine.set_param("freqShiftHz", 200.0);
    engine.set_param("lofiEnabled", 1.0);
    engine.set_param("lofiAmount", 60.0);
    engine.set_param("codecArtifact", 0.5);
    engine.set_param("convolutionEnabled", 1.0);
    engine.set_param("mix", 1.0);

    let mut seed = 41u32;
    for _ in 0..8 {
        let mut left = noise_block(BLOCK, &mut seed);
        let mut right = noise_block(BLOCK, &mut seed);
        engine.process_block(&mut left, &mut right);
    }

    engine.reset();

    assert!(
        engine.band_levels().iter().all(|level| *level == 0.0),
        "the reset left band meters standing: {:?}",
        engine.band_levels()
    );

    // Silence in: any output is audio the reset failed to drop.
    let mut silent_l = vec![0.0_f32; BLOCK];
    let mut silent_r = vec![0.0_f32; BLOCK];
    engine.process_block(&mut silent_l, &mut silent_r);

    let leaked = silent_l
        .iter()
        .chain(silent_r.iter())
        .fold(0.0_f32, |worst, s| worst.max(s.abs()));
    assert!(
        leaked < 1.0e-6,
        "the block after a reset emitted {leaked} — a stage handed the new \
         program the previous one's tail"
    );
}
