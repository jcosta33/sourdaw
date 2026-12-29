//! Test-only fixtures; crate-visible only inside the tests module tree.

pub(crate) fn assert_detector_callback_pcm<const BLOCK: usize>(
    output: &mut daw_engine::CaptureLifecycleDriver,
    expected: &[[f32; 2]],
) {
    let (blocks, remainder) = expected.as_chunks::<BLOCK>();
    assert!(
        remainder.is_empty(),
        "expected PCM fills whole callback blocks"
    );
    for (block, expected) in blocks.iter().enumerate() {
        output.service_owner_commands();
        let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
            .expect("native stereo callback PCM");
        assert_eq!(pcm.len(), BLOCK * 2);
        for (offset, (actual, expected)) in pcm.as_chunks::<2>().0.iter().zip(expected).enumerate()
        {
            assert_eq!(
                actual,
                expected,
                "callback frame {}",
                block * BLOCK + offset
            );
        }
    }
}
