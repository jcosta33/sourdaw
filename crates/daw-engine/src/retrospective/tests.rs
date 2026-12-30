use super::{
    retrospective_capacity_frames, retrospective_capture, RetrospectiveWriter, COMMAND_CAPACITY,
    RETROSPECTIVE_SECONDS,
};

const RATE: f32 = 100.0;
const CHANNELS: usize = 2;

fn arm_and_drain(
    control: &mut super::RetrospectiveControl,
    writer: &mut RetrospectiveWriter,
    track_id: usize,
) {
    control.arm(track_id, RATE, CHANNELS);
    // An empty write drains pending commands without retaining audio.
    writer.write_block(&[], CHANNELS);
}

#[test]
fn armed_retrospective_capture_retains_input() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 7);

    assert!(writer.is_armed());
    assert_eq!(writer.target_track_id(), Some(7));

    let block = [0.25f32, -0.5, 0.75, -1.0];
    writer.write_block(&block, CHANNELS);

    assert_eq!(writer.retained_samples(), block.len());
    let mut out = [0.0f32; 4];
    assert_eq!(writer.copy_retained(&mut out), 4);
    assert_eq!(out, block);
}

#[test]
fn mono_input_is_retained_in_a_stereo_armed_retrospective_ring() {
    let (mut control, mut writer) = retrospective_capture();
    // Punch arms stereo (`DEFAULT_RETROSPECTIVE_CHANNELS = 2`) while the
    // capture callback may deliver mono (`negotiated.channels == 1`).
    control.arm(1, RATE, 2);
    writer.write_block(&[], 2);
    assert!(writer.is_armed());
    assert_eq!(writer.retained_samples(), 0);

    let mono = [0.5f32, -0.25, 0.125];
    writer.write_block(&mono, 1);

    assert_eq!(
        writer.retained_samples(),
        mono.len() * 2,
        "mono frames must be retained as stereo-upmixed interleaved samples"
    );
    let mut out = [0.0f32; 6];
    assert_eq!(writer.copy_retained(&mut out), 6);
    assert_eq!(out, [0.5, 0.5, -0.25, -0.25, 0.125, 0.125]);
}

/// Three frames of a four-input interface: channel `c` of frame `f` is
/// `f * 10 + c`, so the retained order names exactly which samples were kept.
const FOUR_CHANNEL_FRAMES: [f32; 12] = [
    0.0, 1.0, 2.0, 3.0, //
    10.0, 11.0, 12.0, 13.0, //
    20.0, 21.0, 22.0, 23.0,
];

/// What a stereo ring keeps of [`FOUR_CHANNEL_FRAMES`]: channels 0 and 1
/// of every frame, in frame order.
const LEADING_STEREO_OF_FOUR: [f32; 6] = [0.0, 1.0, 10.0, 11.0, 20.0, 21.0];

#[test]
fn wider_input_than_armed_channels_keeps_the_leading_armed_channels() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 1);
    let capacity = writer.capacity_samples();

    writer.write_block(&FOUR_CHANNEL_FRAMES, 4);

    assert_eq!(writer.retained_samples(), LEADING_STEREO_OF_FOUR.len());
    let mut out = [0.0f32; 6];
    assert_eq!(writer.copy_retained(&mut out), 6);
    assert_eq!(out, LEADING_STEREO_OF_FOUR);
    assert_eq!(
        writer.capacity_samples(),
        capacity,
        "a wider device must never grow the armed allocation"
    );
}

#[test]
fn wider_input_whose_length_is_not_whole_frames_is_refused() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 1);

    writer.write_block(&FOUR_CHANNEL_FRAMES[..11], 4);

    assert_eq!(writer.retained_samples(), 0);
}

#[test]
fn an_arm_outside_the_supported_channel_range_retains_nothing() {
    for channels in [0, 3, usize::MAX] {
        let (mut control, mut writer) = retrospective_capture();
        control.arm(1, RATE, channels);
        writer.write_block(&[], channels.min(4));

        assert!(
            !writer.is_armed(),
            "{channels} channels is outside the supported range and must not arm"
        );
        assert_eq!(control.target_track_id(), None);

        writer.write_block(&[0.5; 12], 3);
        assert_eq!(writer.retained_samples(), 0);
        assert_eq!(writer.capacity_samples(), 0);
    }
}

#[test]
fn an_out_of_range_arm_disarms_the_previous_target() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 1);
    assert!(writer.is_armed());

    control.arm(2, RATE, 3);
    writer.write_block(&[], CHANNELS);

    assert!(!writer.is_armed());
    assert_eq!(control.target_track_id(), None);
}

#[test]
fn full_command_ring_then_disarm_leaves_writer_not_retaining() {
    let (mut control, mut writer) = retrospective_capture();

    // Without the reserved slot, the loop's eight undrained Arms would fill
    // the ring and refuse Disarm, leaving control still claiming the last
    // target and the writer armed.
    for track_id in 0..COMMAND_CAPACITY {
        control.arm(track_id, RATE, CHANNELS);
    }
    control.disarm();
    writer.write_block(&[], CHANNELS);

    assert!(
        !writer.is_armed(),
        "disarm must reach the writer even after a burst of undrained arms"
    );
    assert_eq!(writer.retained_samples(), 0);
    assert_eq!(control.target_track_id(), None);
}

#[test]
fn disarm_that_cannot_be_queued_does_not_claim_stopped() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 1);

    // Saturate the command ring, bypassing the disarm-slot reserve.
    for track_id in 0..COMMAND_CAPACITY {
        control.push_arm_leaving_retired(10 + track_id, CHANNELS, CHANNELS * 4);
    }
    assert_eq!(control.target_track_id(), Some(10 + COMMAND_CAPACITY - 1));

    control.disarm();

    assert_eq!(
        control.target_track_id(),
        Some(10 + COMMAND_CAPACITY - 1),
        "control must not claim stopped when Disarm could not be queued"
    );
    writer.write_block(&[], CHANNELS);
    assert!(
        writer.is_armed(),
        "without a delivered Disarm the writer stays armed on the last queued track"
    );
}

#[test]
fn armed_retrospective_capture_longer_than_sixty_seconds_stays_bounded_and_drops_oldest() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 1);

    let capacity = writer.capacity_samples();
    assert_eq!(
        capacity,
        retrospective_capacity_frames(RATE) * CHANNELS,
        "capacity must be exactly sixty seconds at the armed rate"
    );
    assert_eq!(
        capacity,
        (RATE as usize) * RETROSPECTIVE_SECONDS as usize * CHANNELS
    );

    // Distinct ramp so the oldest samples are identifiable once wrapped.
    let mut next = 1.0f32;
    let mut block = vec![0.0f32; CHANNELS];
    let frames_to_write = capacity / CHANNELS + 8;
    for _ in 0..frames_to_write {
        for sample in &mut block {
            *sample = next;
            next += 1.0;
        }
        writer.write_block(&block, CHANNELS);
    }

    assert_eq!(writer.retained_samples(), capacity);

    let mut retained = vec![0.0f32; capacity];
    assert_eq!(writer.copy_retained(&mut retained), capacity);

    // Eight frames past capacity overwrote the first sixteen samples
    // (1.0 … 16.0). The oldest retained sample is therefore 17.0.
    assert!(
        !retained.contains(&1.0) && !retained.contains(&2.0),
        "oldest frames must have been overwritten"
    );
    assert_eq!(retained[0], 17.0);
    // The newest frame is the last one written.
    let last = &retained[retained.len() - CHANNELS..];
    let expected_last = next - CHANNELS as f32;
    assert_eq!(last[0], expected_last);
    assert_eq!(last[1], expected_last + 1.0);
}

#[test]
fn disarmed_retrospective_capture_write_retains_nothing() {
    let (_control, mut writer) = retrospective_capture();
    assert!(!writer.is_armed());

    writer.write_block(&[0.5, -0.5, 0.25, -0.25], CHANNELS);

    assert_eq!(writer.retained_samples(), 0);
    assert_eq!(writer.capacity_samples(), 0);
    let mut out = [1.0f32; 4];
    assert_eq!(writer.copy_retained(&mut out), 0);
}

#[test]
fn later_arm_replaces_previous_retrospective_capture_target() {
    let (mut control, mut writer) = retrospective_capture();
    arm_and_drain(&mut control, &mut writer, 3);
    writer.write_block(&[1.0, 1.0], CHANNELS);
    assert_eq!(writer.retained_samples(), 2);

    arm_and_drain(&mut control, &mut writer, 9);
    assert_eq!(writer.target_track_id(), Some(9));
    assert_eq!(writer.retained_samples(), 0);
    assert_eq!(control.target_track_id(), Some(9));
}

#[cfg(debug_assertions)]
mod capture_alloc_guards {
    use super::*;
    use assert_no_alloc::assert_no_alloc;

    #[test]
    fn the_retrospective_capture_write_path_allocates_nothing() {
        let (mut control, mut writer) = retrospective_capture();
        arm_and_drain(&mut control, &mut writer, 1);

        let block = vec![0.125f32; CHANNELS * 16];
        let mono = vec![0.25f32; 16];
        let oversized_channels = CHANNELS + 1;
        let misaligned = vec![0.5f32; CHANNELS * 8 + 1];

        // Re-arm on the control side (may allocate) so the next write
        // drains an Arm and enters `retire` — a free there must fail this
        // guard. Without that drain the loop would retire nothing and the
        // guard would stay green over a capture-callback free.
        control.arm(2, RATE, CHANNELS);

        assert_no_alloc(|| {
            writer.write_block(&block, CHANNELS);
            writer.write_block(&mono, 1);
            writer.write_block(&block, oversized_channels);
            writer.write_block(&misaligned, CHANNELS);
            for _ in 0..64 {
                writer.write_block(&block, CHANNELS);
            }
        });

        assert!(writer.retained_samples() > 0);
        assert!(writer.retained_samples() <= writer.capacity_samples());
        assert_eq!(writer.target_track_id(), Some(2));
    }

    #[test]
    fn the_wide_input_write_path_keeps_the_leading_channels_and_allocates_nothing() {
        let (mut control, mut writer) = retrospective_capture();
        arm_and_drain(&mut control, &mut writer, 1);

        assert_no_alloc(|| {
            writer.write_block(&FOUR_CHANNEL_FRAMES, 4);
        });

        let mut out = [0.0f32; 6];
        assert_eq!(writer.copy_retained(&mut out), 6);
        assert_eq!(out, LEADING_STEREO_OF_FOUR);
    }

    #[test]
    fn an_out_of_range_arm_allocates_nothing() {
        let (mut control, mut writer) = retrospective_capture();

        assert_no_alloc(|| {
            control.arm(1, RATE, 3);
            control.arm(1, RATE, usize::MAX);
        });

        writer.write_block(&[], CHANNELS);
        assert!(!writer.is_armed());
    }

    #[test]
    fn a_full_retire_ring_does_not_free_on_the_capture_callback() {
        let (mut control, mut writer) = retrospective_capture();
        arm_and_drain(&mut control, &mut writer, 1);

        // Queue replaces up to the disarm-slot reserve, then one more Arm
        // that skips the reserve so one writer drain fills retire exactly.
        for track_id in 2..=COMMAND_CAPACITY {
            control.arm(track_id, RATE, CHANNELS);
        }
        control.push_arm_leaving_retired(
            1 + COMMAND_CAPACITY,
            CHANNELS,
            retrospective_capacity_frames(RATE) * CHANNELS,
        );
        writer.write_block(&[], CHANNELS);
        assert_eq!(writer.target_track_id(), Some(1 + COMMAND_CAPACITY));

        // Disarm without the control side draining retired first: the
        // capture callback's retire finds a full ring. Freeing that Box
        // here fails the guard; forgetting keeps it green.
        control.push_disarm_leaving_retired();
        assert_no_alloc(|| {
            writer.write_block(&[], CHANNELS);
        });
        assert!(!writer.is_armed());
    }
}
