use super::*;

struct FixedDelayPlugin {
    left: Vec<f32>,
    right: Vec<f32>,
    cursor: usize,
}

impl FixedDelayPlugin {
    fn new(delay_frames: usize) -> Self {
        Self {
            left: vec![0.0; delay_frames],
            right: vec![0.0; delay_frames],
            cursor: 0,
        }
    }
}

impl crate::plugin_slot::NativePlugin for FixedDelayPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        let cap = self.left.len();
        if cap == 0 {
            return;
        }
        for i in 0..num_samples {
            let in_l = left[i];
            let in_r = right[i];
            left[i] = self.left[self.cursor];
            right[i] = self.right[self.cursor];
            self.left[self.cursor] = in_l;
            self.right[self.cursor] = in_r;
            self.cursor = (self.cursor + 1) % cap;
        }
    }

    fn name(&self) -> &str {
        "fixed-delay-test-plugin"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

fn asymmetric_send_pdc_commands(
    impulse_frames: usize,
    latency_frames: usize,
) -> Vec<GraphCommand> {
    use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
    use crate::timeline::{ChainEntry, DeviceKind, SendTap, TimelineBus};

    let mut impulse_left = vec![0.0f32; impulse_frames];
    let mut impulse_right = vec![0.0f32; impulse_frames];
    impulse_left[0] = 1.0;
    impulse_right[0] = 1.0;

    vec![
        GraphCommand::AddTrack(TimelineTrack::new(1)),
        GraphCommand::AddTrack(TimelineTrack::new(2)),
        GraphCommand::AddBus(TimelineBus::new(10)),
        GraphCommand::AddPlugin(100, Box::new(FixedDelayPlugin::new(latency_frames)), None),
        GraphCommand::SetEffectLatency {
            effect_id: 100,
            latency_frames,
            dry_delay: CompensationDelay::for_latency(latency_frames),
        },
        GraphCommand::InsertBusDevice {
            bus_id: 10,
            entry: ChainEntry {
                effect_id: 100,
                kind: DeviceKind::Effect,
            },
            index: 0,
            hold: None,
        },
        GraphCommand::AddSend {
            track_id: 2,
            bus_id: 10,
            tap: SendTap::PostFader,
            level: 1.0,
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        },
        GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                impulse_left.clone().into(),
                impulse_right.clone().into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: impulse_frames as u64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ),
        GraphCommand::AddClip(
            2,
            TimelineClip::new(
                2,
                impulse_left.into(),
                impulse_right.into(),
                ClipPlacement {
                    start_frame: 0,
                    source_offset_frames: 0,
                    length_frames: impulse_frames as u64,
                },
                ClipPlayback::at_gain(1.0),
            ),
        ),
        GraphCommand::SetTransport(playing_transport()),
    ]
}

#[test]
fn asymmetric_send_routes_align_live_and_offline_on_frame_288() {
    const LATENCY_FRAMES: usize = 288;
    const RENDER_FRAMES: usize = 512;

    // OfflineRenderer parity check.
    let mut offline = OfflineRenderer::new(48_000.0, 32);
    for command in asymmetric_send_pdc_commands(RENDER_FRAMES, LATENCY_FRAMES) {
        offline.push(command).expect("offline batch should fit");
    }
    offline.settle_graph();
    assert_eq!(offline.master_summing_depth(), LATENCY_FRAMES);
    {
        let timeline = offline.scheduler.timeline();
        assert_eq!(
            timeline
                .track(1)
                .expect("track 1 present")
                .output_delay_frames(),
            LATENCY_FRAMES
        );
        assert_eq!(
            timeline
                .track(2)
                .expect("track 2 present")
                .output_delay_frames(),
            LATENCY_FRAMES
        );
        assert_eq!(
            timeline
                .track(2)
                .expect("track 2 present")
                .send_delay_frames(10),
            Some(0)
        );
        assert_eq!(
            timeline
                .bus(10)
                .expect("bus 10 present")
                .output_delay_frames(),
            0
        );
    }
    let (offline_left, offline_right) = offline.render(RENDER_FRAMES);

    // Live AudioScheduler parity check.
    let (mut command_tx, command_rx) = rtrb::RingBuffer::new(32);
    let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(32);
    let mut live = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    for command in asymmetric_send_pdc_commands(RENDER_FRAMES, LATENCY_FRAMES) {
        command_tx.push(command).expect("live batch should fit");
    }
    live.update_graph();
    while retired_rx.pop().is_ok() {}
    let mut live_left = vec![0.0f32; RENDER_FRAMES];
    let mut live_right = vec![0.0f32; RENDER_FRAMES];
    for start in (0..RENDER_FRAMES).step_by(128) {
        let end = (start + 128).min(RENDER_FRAMES);
        live.process_block(
            &mut live_left[start..end],
            &mut live_right[start..end],
            end - start,
        );
    }

    let mut expected = vec![0.0f32; RENDER_FRAMES];
    // Track 1 direct + Track 2 direct + Track 2 -> Bus 10 all land on frame 288.
    expected[LATENCY_FRAMES] = 3.0;
    assert_eq!(offline_left, expected);
    assert_eq!(offline_right, expected);
    assert_eq!(live_left, expected);
    assert_eq!(live_right, expected);

    // Cropping master_summing_depth lands all three routes on frame 0.
    let depth = offline.master_summing_depth();
    assert_eq!(offline_left[depth], 3.0);
    assert_eq!(live_left[depth], 3.0);
}
