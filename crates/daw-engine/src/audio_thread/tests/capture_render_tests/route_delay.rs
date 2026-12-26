use super::*;

#[test]
fn monitored_track_bypasses_route_delay_while_keeping_bus_and_sibling_depth() {
    use crate::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
    use crate::scheduler::PluginCore;
    use crate::timeline::{ChainEntry, DeviceKind, SendTap, TimelineBus, TimelineTrack};

    const LATENCY_FRAMES: usize = 288;
    let mut harness = RenderHarness::new();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(GraphCommand::AddBus(TimelineBus::new(10)));
    harness.send(GraphCommand::AddEffect(
        20,
        PluginCore::stock_gain_with_patch(&[]),
        None,
    ));
    harness.send(GraphCommand::SetEffectLatency {
        effect_id: 20,
        latency_frames: LATENCY_FRAMES,
        dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
    });
    harness.send(GraphCommand::InsertBusDevice {
        bus_id: 10,
        entry: ChainEntry {
            effect_id: 20,
            kind: DeviceKind::Effect,
        },
        index: 0,
        hold: None,
    });
    harness.send(GraphCommand::AddEffect(
        21,
        PluginCore::stock_gain_with_patch(&[]),
        None,
    ));
    harness.send(GraphCommand::SetEffectLatency {
        effect_id: 21,
        latency_frames: LATENCY_FRAMES,
        dry_delay: CompensationDelay::for_latency(LATENCY_FRAMES),
    });
    harness.send(GraphCommand::InsertTrackDevice {
        track_id: 1,
        entry: ChainEntry {
            effect_id: 21,
            kind: DeviceKind::Effect,
        },
        index: 0,
        hold: None,
    });
    harness.send(GraphCommand::AddSend {
        track_id: 2,
        bus_id: 10,
        tap: SendTap::PostFader,
        level: 1.0,
        delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
    });
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 10,
        tap: SendTap::PostFader,
        level: 1.0,
        delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
    });
    harness.send(GraphCommand::SetTrackInputMonitoring(2, true));

    let (feed, mut monitor, _newest_block_start) = fill_monitor_feed();
    harness.feed_tx.write(Some(feed));
    let mut output = [0.0; 2 * CALLBACK_FRAMES];
    assert_no_alloc::assert_no_alloc(|| harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0));
    assert!(
        output.iter().any(|sample| *sample != 0.0),
        "monitored live input must render audibly inside the assert_no_alloc guard"
    );

    assert!(GraphCommand::SetTrackInputMonitoring(2, true).dirties_compensation());
    assert!(GraphCommand::ReleaseTrackInputCarrier(2).dirties_compensation());
    let timeline = harness.renderer.scheduler.timeline();
    let monitored = timeline.track(2).expect("track 2 present");
    let sibling = timeline.track(1).expect("track 1 present");
    assert_eq!(monitored.output_delay_frames(), 0);
    assert_eq!(monitored.send_delay_frames(10), Some(0));
    assert_eq!(sibling.output_delay_frames(), LATENCY_FRAMES);
    assert_eq!(sibling.send_delay_frames(10), Some(0));
    assert_eq!(
        timeline.master_summing_depth(),
        2 * LATENCY_FRAMES,
        "sibling through latent bus keeps full summing depth"
    );

    harness.send(GraphCommand::SetTrackInputMonitoring(2, false));
    write_monitor_blocks(
        &mut monitor,
        OUTPUT_CHANNELS,
        CALLBACK_FRAMES / DEVICE_BLOCK,
    );
    assert_no_alloc::assert_no_alloc(|| harness.renderer.render(&mut output, OUTPUT_CHANNELS, 0));
    let timeline = harness.renderer.scheduler.timeline();
    assert_eq!(
        timeline
            .track(2)
            .expect("track 2 present")
            .output_delay_frames(),
        2 * LATENCY_FRAMES
    );
    assert_eq!(
        timeline
            .track(2)
            .expect("track 2 present")
            .send_delay_frames(10),
        Some(LATENCY_FRAMES)
    );
}
