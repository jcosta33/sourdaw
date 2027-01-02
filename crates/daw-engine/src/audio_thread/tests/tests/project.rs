use super::*;

#[test]
fn project_open_panic_refuses_request_and_owner_accepts_next() {
    use crate::device::{
        CaptureFn, InputBackend, InputOpenRefusal, InputOpenRequest, NegotiatedInput, OpenInput,
        StreamErrorFn,
    };
    use std::sync::atomic::AtomicUsize;
    static ATTEMPTS: AtomicUsize = AtomicUsize::new(0);
    struct Unopened;
    impl OpenInput for Unopened {
        type Stream = ();
        fn negotiated(&self) -> NegotiatedInput {
            unreachable!()
        }
        fn start(self, _: CaptureFn, _: StreamErrorFn) -> Result<(), InputOpenRefusal> {
            unreachable!()
        }
    }
    struct Backend;
    impl InputBackend for Backend {
        type Open = Unopened;
        fn open_default_input(_: InputOpenRequest) -> Result<Unopened, InputOpenRefusal> {
            Err(InputOpenRefusal::NoDefaultInputDevice)
        }
        fn open_project_input(
            _: InputOpenRequest,
            _: &str,
            _: u64,
        ) -> Result<Unopened, InputOpenRefusal> {
            if ATTEMPTS.fetch_add(1, Ordering::Relaxed) == 0 {
                panic!("project open panic");
            }
            Err(InputOpenRefusal::UnqualifiedClock)
        }
    }
    ATTEMPTS.store(0, Ordering::Relaxed);
    let mut take = None;
    let mut capture = None;
    let mut pending_capture = None;
    let handle = spawn_owned_audio_stream(
        || Ok::<(), AudioThreadError>(()),
        move |_: &mut (), command| {
            super::stream::answer_project_or_capture::<Backend>(
                &mut take,
                48_000.0,
                Some(crate::device::EngineClockObservation {
                    domain_id: 1,
                    domain_frame: 20,
                    engine_frame: 20,
                    engine_epoch: 1,
                    valid: true,
                }),
                &mut capture,
                &mut pending_capture,
                command,
            );
        },
        new_render_liveness(),
    )
    .unwrap();
    for expected in [
        crate::ProjectTakeError::InputFailed,
        crate::ProjectTakeError::UnqualifiedClock,
    ] {
        let (result, receiver) = mpsc::channel();
        let active = Arc::new(AtomicBool::new(true));
        handle
            .request_project_take(crate::project_take::PendingProjectTake {
                request: crate::project_take::PendingRequest::Legacy(crate::ProjectTakeRequest {
                    first_frame: 0,
                    frame_count: 1,
                    endpoints: vec![crate::ProjectTakeEndpoint {
                        endpoint: "first".into(),
                        left: 0,
                        right: 1,
                    }],
                }),
                engine_epoch: 1,
                result,
                cancel: Arc::new(AtomicBool::new(false)),
                active: Arc::clone(&active),
                deadline: std::time::Instant::now() + Duration::from_secs(1),
            })
            .unwrap();
        assert_eq!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            Err(expected)
        );
        assert!(!active.load(Ordering::Acquire));
    }
    let (done, received) = mpsc::channel();
    handle
        .owner_tx
        .send(super::OwnerCommand::Barrier(done))
        .unwrap();
    received.recv_timeout(Duration::from_secs(1)).unwrap();
    drop(handle);
}

#[test]
fn project_ticket_deadline_waits_for_stream_stop_acknowledgement() {
    use crate::device::{
        CaptureFn, InputBackend, InputClockObservation, InputOpenRefusal, InputOpenRequest,
        NegotiatedInput, OpenInput, StreamErrorFn,
    };
    use std::sync::{Mutex, OnceLock};
    struct StopGate {
        entered: mpsc::Sender<()>,
        release: mpsc::Receiver<()>,
    }
    static GATE: OnceLock<Mutex<Option<StopGate>>> = OnceLock::new();
    struct Stream(StopGate);
    impl Drop for Stream {
        fn drop(&mut self) {
            let _ = self.0.entered.send(());
            let _ = self.0.release.recv_timeout(Duration::from_secs(5));
        }
    }
    struct Open {
        gate: StopGate,
    }
    impl OpenInput for Open {
        type Stream = Stream;
        fn negotiated(&self) -> NegotiatedInput {
            NegotiatedInput {
                sample_rate: 48_000.0,
                channels: 2,
                period_frames: 64,
                device_id: None,
                device_name: None,
            }
        }
        fn qualification(&self) -> Option<InputClockObservation> {
            Some(InputClockObservation {
                domain_id: 1,
                domain_frame: 10,
                source_frame: 10,
                stream_epoch: 1,
                valid: true,
            })
        }
        fn start(self, _: CaptureFn, _: StreamErrorFn) -> Result<Stream, InputOpenRefusal> {
            Ok(Stream(self.gate))
        }
    }
    struct Backend;
    impl InputBackend for Backend {
        type Open = Open;
        fn open_default_input(_: InputOpenRequest) -> Result<Open, InputOpenRefusal> {
            Err(InputOpenRefusal::NoDefaultInputDevice)
        }
        fn open_project_input(
            _: InputOpenRequest,
            _: &str,
            _epoch: u64,
        ) -> Result<Open, InputOpenRefusal> {
            let gate = GATE
                .get()
                .unwrap()
                .lock()
                .unwrap()
                .take()
                .ok_or(InputOpenRefusal::UnqualifiedClock)?;
            Ok(Open { gate })
        }
    }
    struct Release(Option<mpsc::Sender<()>>);
    impl Drop for Release {
        fn drop(&mut self) {
            if let Some(tx) = self.0.take() {
                let _ = tx.send(());
            }
        }
    }
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    *GATE.get_or_init(|| Mutex::new(None)).lock().unwrap() = Some(StopGate {
        entered: entered_tx,
        release: release_rx,
    });
    let mut release = Release(Some(release_tx));
    let mut take = None;
    let mut capture = None;
    let mut pending_capture = None;
    let (mut engine, _commands, _retired) = crate::engine_handle_for_command_capture(8).unwrap();
    let engine_epoch = engine.instance_id();
    let owner = spawn_owned_audio_stream(
        || Ok::<(), AudioThreadError>(()),
        move |_: &mut (), command| {
            let starting = matches!(command, super::OwnerCommand::StartProjectTake(_));
            super::stream::answer_project_or_capture::<Backend>(
                &mut take,
                48_000.0,
                Some(crate::device::EngineClockObservation {
                    domain_id: 1,
                    domain_frame: 20,
                    engine_frame: 20,
                    engine_epoch,
                    valid: true,
                }),
                &mut capture,
                &mut pending_capture,
                command,
            );
            if let Some(take) = take.as_mut().filter(|_| starting) {
                take.expire_for_test();
            }
        },
        new_render_liveness(),
    )
    .unwrap();
    engine.audio_thread = owner;
    let ticket = engine
        .request_project_take(crate::ProjectTakeRequest {
            first_frame: 0,
            frame_count: 1,
            endpoints: vec![crate::ProjectTakeEndpoint {
                endpoint: "first".into(),
                left: 0,
                right: 1,
            }],
        })
        .unwrap();
    let entered = entered_rx.recv_timeout(Duration::from_secs(2));
    let (answer_tx, answer_rx) = mpsc::channel();
    let waiter = thread::spawn(move || {
        let _ = answer_tx.send(ticket.wait());
    });
    let before_release = answer_rx.recv_timeout(Duration::from_secs(1));
    drop(release.0.take());
    let after_release = match before_release.as_ref() {
        Ok(_) => None,
        Err(_) => answer_rx.recv_timeout(Duration::from_secs(2)).ok(),
    };
    if before_release.is_err() && after_release.is_none() {
        drop(engine);
        let _ = waiter.join();
        panic!("owner did not send a terminal after stream release");
    }
    waiter.join().unwrap();
    let successor_ticket = engine
        .request_project_take(crate::ProjectTakeRequest {
            first_frame: 0,
            frame_count: 1,
            endpoints: vec![crate::ProjectTakeEndpoint {
                endpoint: "first".into(),
                left: 0,
                right: 1,
            }],
        })
        .unwrap();
    let (successor_tx, successor_rx) = mpsc::channel();
    let successor_thread = thread::spawn(move || {
        let _ = successor_tx.send(successor_ticket.wait());
    });
    let successor = successor_rx.recv_timeout(Duration::from_secs(2));
    drop(engine);
    successor_thread.join().unwrap();
    assert!(entered.is_ok(), "fixture stream must reach stop barrier");
    assert!(
        before_release.is_err(),
        "ticket returned {before_release:?} before stream stop acknowledgement"
    );
    assert_eq!(after_release, Some(Err(crate::ProjectTakeError::Deadline)));
    assert_eq!(
        successor,
        Ok(Err(crate::ProjectTakeError::UnqualifiedClock))
    );
}

#[test]
fn overlapping_rejected_project_take_does_not_clear_active_recording_flag() {
    let (mut engine, _commands, _adopted) = crate::engine_handle_for_command_capture(8).unwrap();
    let (owner, owner_rx) = observed_audio_thread_handle();
    engine.audio_thread = owner;

    let request = || crate::ProjectTakeRequest {
        first_frame: 0,
        frame_count: 1,
        endpoints: vec![crate::ProjectTakeEndpoint {
            endpoint: "first".into(),
            left: 0,
            right: 1,
        }],
    };

    let _first_ticket = engine.request_project_take(request()).unwrap();
    let OwnerCommand::StartProjectTake(first) = owner_rx.recv().unwrap() else {
        panic!("expected first StartProjectTake");
    };
    assert!(engine.has_active_recording());

    let _second_ticket = engine.request_project_take(request()).unwrap();
    let OwnerCommand::StartProjectTake(second) = owner_rx.recv().unwrap() else {
        panic!("expected second StartProjectTake");
    };
    second.active.store(false, Ordering::Release);
    assert!(engine.has_active_recording());

    let _third_ticket = engine.request_project_take(request()).unwrap();
    let OwnerCommand::StartProjectTake(third) = owner_rx.recv().unwrap() else {
        panic!("expected third StartProjectTake");
    };
    assert!(engine.has_active_recording());

    first.active.store(false, Ordering::Release);
    third.active.store(false, Ordering::Release);
    assert!(!engine.has_active_recording());
}
