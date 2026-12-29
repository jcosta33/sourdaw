use super::*;

#[test]
fn capture_period_observation_reports_open_first_serve_refusal_and_close_separately() {
    let _opens = counted_opens();
    let (mut engine, feeds, commands) = lifecycle_engine(false);
    let prepared = engine.prepare_capture_consumer_registration(7).unwrap();
    let period = prepared.period().clone();
    assert_eq!(
        period.snapshot(),
        super::CapturePeriodSnapshot {
            opened: false,
            first_served: None,
            failure: None,
            closed: false,
        }
    );
    prepared.commit().unwrap();
    owner_settled(&engine);
    let opened = period.snapshot();
    assert!(opened.opened);
    assert_eq!(
        opened.first_served, None,
        "backend start does not mean first input"
    );
    let mut renderer = lifecycle_renderer(commands, feeds);
    let mut output = [0.0; RENDER_READ * DEVICE_CHANNELS];
    assert_no_alloc::assert_no_alloc(|| renderer.render(&mut output, DEVICE_CHANNELS, 0));
    assert_eq!(
        period.snapshot().first_served,
        Some(super::CaptureFirstInput {
            position_frames: 0,
            frames: RENDER_READ,
        })
    );
    engine.unregister_capture_consumer(7).unwrap();
    owner_settled(&engine);
    assert!(period.snapshot().closed);
    assert_eq!(INPUT_DROPS.load(Ordering::SeqCst), 1);
    drop(renderer);
    drop(engine);

    let mut pending = Some(pending_capture().pending);
    let refused = pending.as_ref().unwrap().observation.clone();
    let mut capture = None;
    open_requested_capture::<AbsentInput>(&mut capture, &mut pending);
    let failure = refused
        .snapshot()
        .failure
        .expect("owner refusal is durable");
    assert!(!refused.snapshot().opened);
    assert!(!refused.snapshot().closed);
    assert_eq!(refused.snapshot().first_served, None);
    pending
        .as_ref()
        .unwrap()
        .capture_refusal_slot
        .store(0, Ordering::Relaxed);
    assert_eq!(
        refused.snapshot().failure,
        Some(failure),
        "event drain cannot erase outcome"
    );
    super::stream::answer_capture_command::<AbsentInput>(
        &mut capture,
        &mut pending,
        super::OwnerCommand::CloseCapture,
    );
    assert!(refused.snapshot().closed);
    assert_eq!(refused.snapshot().failure, Some(failure));

    fn assert_durable_refusal<B: InputBackend>(expected: StreamErrorKind) {
        let mut pending = Some(pending_capture().pending);
        let period = pending.as_ref().unwrap().observation.clone();
        let mut capture = None;
        open_requested_capture::<B>(&mut capture, &mut pending);
        assert!(capture.is_none());
        assert_eq!(
            period.snapshot(),
            super::CapturePeriodSnapshot {
                opened: false,
                first_served: None,
                failure: Some(expected),
                closed: false,
            },
            "a refused start or panicked backend cannot acknowledge opened or closed"
        );
        pending
            .as_ref()
            .unwrap()
            .capture_refusal_slot
            .store(0, Ordering::Relaxed);
        assert_eq!(period.snapshot().failure, Some(expected));
        super::stream::answer_capture_command::<B>(
            &mut capture,
            &mut pending,
            super::OwnerCommand::CloseCapture,
        );
        assert!(period.snapshot().closed);
        assert_eq!(period.snapshot().failure, Some(expected));
    }
    struct PanickingInput;
    impl InputBackend for PanickingInput {
        type Open = OpenTestInput;

        fn open_default_input(_request: InputOpenRequest) -> Result<Self::Open, InputOpenRefusal> {
            panic!("controlled capture backend open panic");
        }
    }
    assert_durable_refusal::<BusyStartInput>(StreamErrorKind::DeviceBusy);
    assert_durable_refusal::<PanickingInput>(StreamErrorKind::BackendSpecific);

    #[cfg(feature = "command-capture-fixture")]
    {
        let (mut engine, mut driver) = crate::capture_lifecycle_fixture(4, false).unwrap();
        let period = engine
            .prepare_capture_consumer_registration(17)
            .unwrap()
            .commit()
            .unwrap();
        driver.service_owner_commands();
        let errors = &mut driver.capture.as_mut().unwrap()._errors;
        assert_no_alloc::assert_no_alloc(|| errors(StreamErrorKind::Xrun));
        assert_eq!(
            period.snapshot().failure,
            None,
            "a dropout is not terminal input failure"
        );
        assert_no_alloc::assert_no_alloc(|| errors(StreamErrorKind::DeviceNotAvailable));
        assert_eq!(
            period.snapshot().failure,
            Some(StreamErrorKind::DeviceNotAvailable)
        );
        engine.drain_engine_events();
        assert_eq!(
            period.snapshot().failure,
            Some(StreamErrorKind::DeviceNotAvailable),
            "event drain cannot erase backend failure"
        );
        engine.unregister_capture_consumer(17).unwrap();
        assert!(
            !period.snapshot().closed,
            "release acceptance is not backend close completion"
        );
        driver.service_owner_commands();
        assert!(period.snapshot().closed);
    }
}

#[test]
fn reopened_period_first_serve_cannot_be_published_by_the_old_feed() {
    let _opens = counted_opens();
    let (mut engine, feeds, commands) = lifecycle_engine(false);
    let first = engine
        .prepare_capture_consumer_registration(7)
        .unwrap()
        .commit()
        .unwrap();
    owner_settled(&engine);
    let mut renderer = lifecycle_renderer(commands, feeds);
    renderer.adopt_capture_feed();
    let old_feed = renderer.capture_feed.as_mut().unwrap();
    assert!(old_feed.period.as_ref().unwrap().same_period(&first));
    engine.unregister_capture_consumer(7).unwrap();
    engine.register_capture_consumer(8).unwrap();
    owner_settled(&engine);
    let current = engine.capture_period.clone();
    assert!(!current.same_period(&first));
    assert!(first.snapshot().closed);
    assert!(current.snapshot().opened);
    assert_eq!(current.snapshot().first_served, None);
    // Until retirement capacity is supplied the renderer must keep the
    // old, inactive feed. A new period cannot inherit its witness.
    renderer.deliver_capture(RENDER_READ);
    assert_eq!(current.snapshot().first_served, None);
    assert_eq!(first.snapshot().first_served, None);
    let (retired_tx, mut retired_rx) = RingBuffer::new(1);
    renderer.retired_capture_tx = Some(retired_tx);
    renderer.adopt_capture_feed();
    assert_no_alloc::assert_no_alloc(|| renderer.deliver_capture(RENDER_READ));
    assert!(current.snapshot().first_served.is_some());
    assert_eq!(first.snapshot().first_served, None);
    assert!(retired_rx.pop().is_ok());
    assert!(!engine.is_current_capture_period(&first));
    assert!(engine.is_current_capture_period(&current));
}

struct CadenceService {
    ready: Arc<AtomicBool>,
    visited: mpsc::Sender<()>,
    stopped: Option<mpsc::Sender<()>>,
}
impl super::CaptureCompletionService for CadenceService {
    fn service(&mut self) -> super::CaptureServiceProgress {
        if !self.ready.load(Ordering::Acquire) {
            return super::CaptureServiceProgress::Pending;
        }
        let _ = self.visited.send(());
        super::CaptureServiceProgress::Complete
    }
    fn engine_stopped(&mut self) {
        if let Some(stopped) = self.stopped.take() {
            let _ = stopped.send(());
        }
    }
}

#[test]
fn capture_feed_reclaimer_services_take_work_without_ui_commands() {
    let (engine, _commands, _retired) = crate::engine_handle_for_command_capture(4).unwrap();
    let ready = Arc::new(AtomicBool::new(false));
    let (visited, visits) = mpsc::channel();
    engine
        .adopt_capture_completion_service(Box::new(CadenceService {
            ready: Arc::clone(&ready),
            visited,
            stopped: None,
        }))
        .unwrap();
    assert!(visits.try_recv().is_err());
    ready.store(true, Ordering::Release);
    visits
        .recv_timeout(Duration::from_secs(2))
        .expect("existing capture cadence performs completion without a command or UI poll");
}

struct BlockedPluginDrop {
    entered: mpsc::Sender<()>,
    release: mpsc::Receiver<()>,
}
impl Drop for BlockedPluginDrop {
    fn drop(&mut self) {
        let _ = self.entered.send(());
        let _ = self.release.recv_timeout(Duration::from_secs(3));
    }
}

#[test]
fn capture_completion_progresses_while_plugin_reclaimer_is_blocked() {
    let (mut plugin_tx, plugin_rx) = RingBuffer::new(1);
    let (shutdown, _adopt) = super::handle::spawn_retirement_reclaimer(plugin_rx).unwrap();
    let (entered, blocked) = mpsc::channel();
    let (release, released) = mpsc::channel();
    assert!(plugin_tx
        .push(BlockedPluginDrop {
            entered,
            release: released
        })
        .is_ok());
    blocked
        .recv_timeout(Duration::from_secs(2))
        .expect("plugin destructor is blocked");
    let (engine, _commands, _retired) = crate::engine_handle_for_command_capture(4).unwrap();
    let (visited, visits) = mpsc::channel();
    engine
        .adopt_capture_completion_service(Box::new(CadenceService {
            ready: Arc::new(AtomicBool::new(true)),
            visited,
            stopped: None,
        }))
        .unwrap();
    let completed = visits.recv_timeout(Duration::from_secs(2));
    release.send(()).unwrap();
    shutdown.send(()).unwrap();
    completed.expect("capture completion is independent from arbitrary plugin destructor stalls");
}

#[test]
fn capture_service_teardown_does_not_reenter_locked_engine() {
    let (engine, _commands, _retired) = crate::engine_handle_for_command_capture(4).unwrap();
    let engine = Arc::new(Mutex::new(Some(engine)));
    let (visited, _visits) = mpsc::channel();
    let (stopped, stopped_rx) = mpsc::channel();
    let mut locked = engine.lock().unwrap();
    locked
        .as_ref()
        .unwrap()
        .adopt_capture_completion_service(Box::new(CadenceService {
            ready: Arc::new(AtomicBool::new(false)),
            visited,
            stopped: Some(stopped),
        }))
        .unwrap();
    drop(locked.take());
    stopped_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("shutdown callback completes while caller still holds the engine mutex");
    assert!(locked.is_none());
}
