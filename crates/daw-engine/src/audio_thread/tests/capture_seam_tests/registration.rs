use super::*;

#[cfg(feature = "command-capture-fixture")]
struct PreparedTakeProbe {
    period: Arc<std::sync::OnceLock<super::CapturePeriodObservation>>,
    observed: Arc<AtomicBool>,
}

#[cfg(feature = "command-capture-fixture")]
impl crate::plugin_slot::NativePlugin for PreparedTakeProbe {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _frames: usize) {}
    fn process_capture_input(&mut self, block: crate::plugin_slot::CaptureInputBlock<'_>) {
        if !block.served {
            return;
        }
        let period = self
            .period
            .get()
            .expect("take was bound before graph admission");
        let snapshot = period.snapshot();
        assert!(snapshot.opened);
        assert_eq!(
            snapshot.first_served,
            Some(super::CaptureFirstInput {
                position_frames: block.position_frames,
                frames: block.frames,
            }),
            "the same renderer published its witness before this slot consumed its first audio"
        );
        self.observed.store(true, Ordering::Release);
    }
    fn name(&self) -> &str {
        "prepared-take-probe"
    }
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

#[test]
fn capture_registration_publishes_only_after_take_preparation() {
    let (mut engine, mut commands, _retired) = crate::engine_handle_for_command_capture(1).unwrap();
    let (handle, owner_commands) = super::observed_audio_thread_handle();
    engine.audio_thread = handle;
    {
        let prepared = engine.prepare_capture_consumer_registration(7).unwrap();
        assert!(!prepared.period().snapshot().opened);
        assert_eq!(
            commands.slots(),
            0,
            "preparation publishes no graph command"
        );
        assert!(
            owner_commands.try_recv().is_err(),
            "preparation acquires no input"
        );
        drop(prepared);
    }
    assert!(engine.capture_consumers.is_empty());
    assert!(!engine.capture_period_requested);
    let prepared = engine.prepare_capture_consumer_registration(7).unwrap();
    let bound = prepared.period().clone();
    let committed = prepared.commit().unwrap();
    assert!(bound.same_period(&committed));
    assert!(matches!(
        commands.pop(),
        Ok(crate::GraphCommand::RegisterCaptureConsumer(7))
    ));
    assert!(matches!(
        owner_commands.try_recv(),
        Ok(super::OwnerCommand::OpenCapture)
    ));
    assert_eq!(engine.capture_consumers, vec![7]);
    assert!(
        engine.prepare_capture_consumer_registration(7).is_err(),
        "duplicate admission is refused before priming"
    );
    engine.set_track_mute(1, true).unwrap();
    assert!(
        engine.prepare_capture_consumer_registration(8).is_err(),
        "full graph ring refuses before native priming"
    );
    assert_eq!(engine.capture_consumers, vec![7]);

    #[cfg(feature = "command-capture-fixture")]
    {
        let (mut engine, mut driver) = crate::capture_lifecycle_fixture(8, false).unwrap();
        let period = Arc::new(std::sync::OnceLock::new());
        let observed = Arc::new(AtomicBool::new(false));
        engine
            .add_hosted_plugin(
                17,
                Box::new(PreparedTakeProbe {
                    period: Arc::clone(&period),
                    observed: Arc::clone(&observed),
                }),
            )
            .unwrap();
        let prepared = engine.prepare_capture_consumer_registration(17).unwrap();
        period.set(prepared.period().clone()).unwrap();
        prepared.commit().unwrap();
        driver.service_owner_commands();
        assert!(period.get().unwrap().snapshot().opened);
        assert_eq!(period.get().unwrap().snapshot().first_served, None);
        let input = [0.75; RENDER_READ * DEVICE_CHANNELS];
        for _ in 0..BLOCKS_AT_START {
            assert_no_alloc::assert_no_alloc(|| {
                driver.deliver_input(&input, DEVICE_CHANNELS).unwrap()
            });
        }
        assert_no_alloc::assert_no_alloc(|| driver.render(RENDER_READ).unwrap());
        assert!(
            observed.load(Ordering::Acquire),
            "the fixture must deliver to the plugin on the same graph"
        );
        drop(engine);
        driver.service_owner_commands();
        assert!(period.get().unwrap().snapshot().closed);
        assert!(
            driver.render(RENDER_READ).is_err(),
            "fixture shutdown stops its actual renderer before completion teardown"
        );
    }
}

#[test]
fn capture_open_success_precedes_first_feed_publication() {
    let PendingUnderTest {
        mut pending,
        mut feed_rx,
        ..
    } = pending_capture();
    let observation = pending.observation.clone();
    let (reached, at_publication) = mpsc::channel();
    let (proceed, wait) = mpsc::channel();
    pending.publication_gate = Some(super::capture::FeedPublicationGate {
        reached,
        proceed: wait,
    });
    let (handle, dropped) = owner_thread_over::<PresentInput>(Some(pending));
    handle.request_capture_open();
    at_publication
        .recv_timeout(Duration::from_secs(2))
        .expect("owner reached prepublication gate");
    let opened_before_publication = observation.snapshot().opened;
    let feed_before_publication = take_capture_feed(&mut feed_rx).is_some();
    // Always release the backend before asserting, including a failed probe.
    proceed.send(()).unwrap();
    assert!(
        opened_before_publication,
        "backend start must precede the feed publication instruction"
    );
    assert!(
        !feed_before_publication,
        "the gated handoff has not published"
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    let feed = loop {
        if let Some(feed) = take_capture_feed(&mut feed_rx) {
            break feed;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "owner did not publish the feed"
        );
        std::thread::yield_now();
    };
    assert_eq!(
        observation.snapshot().first_served,
        None,
        "feed publication cannot claim renderer delivery"
    );
    assert!(feed.period.as_ref().unwrap().same_period(&observation));
    drop(handle);
    wait_for_teardown(&dropped);
}

#[cfg(all(feature = "command-capture-fixture", debug_assertions))]
#[test]
fn grouped_qualified_callback_does_not_allocate() {
    let (mut engine, mut driver) = crate::capture_lifecycle_fixture(64, false).unwrap();
    let epoch = engine.instance_id();
    let ticket = engine
        .request_grouped_project_take(crate::GroupedProjectTakeRequest {
            first_frame: 12,
            frame_count: 128,
            routes: (0..32)
                .map(|channel| crate::GroupedProjectTakeRoute {
                    track_id: format!("track-{channel}"),
                    endpoint: "wide-first".into(),
                    selection: crate::ProjectTakeSelection::Mono(channel),
                })
                .collect(),
        })
        .unwrap();
    driver.service_owner_commands();
    let stream = driver.project_stream_epoch(0).unwrap();
    let input = [0.75; 128 * 32];
    assert_no_alloc::assert_no_alloc(|| {
        driver
            .deliver_project_input(0, 100, &input, epoch, stream)
            .unwrap()
    });
    driver.service_owner_commands();
    let take = ticket.wait().unwrap();
    assert_eq!(take.tracks.len(), 32);
    assert!(take
        .tracks
        .iter()
        .all(|track| track.channels[0] == vec![0.75; 128]));
}
