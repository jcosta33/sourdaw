//! Bounded native project take requests.
//!
//! A native host may persist a completed qualified take as one interleaved float
//! WAV without replacing an existing destination. Per-route project media and
//! streaming recording remain separate work.

use daw_engine::{ProjectTakeError, ProjectTakeRequest, ProjectTakeTicket};

use crate::state::AppState;

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureProjectTakeError {
    NoEngine,
    EngineLock,
    Capture(ProjectTakeError),
}

pub fn capture_project_take(
    request: ProjectTakeRequest,
    state: &AppState,
) -> Result<ProjectTakeTicket, CaptureProjectTakeError> {
    {
        let mut engine = state
            .engine
            .lock()
            .map_err(|_| CaptureProjectTakeError::EngineLock)?;
        engine
            .as_mut()
            .ok_or(CaptureProjectTakeError::NoEngine)?
            .request_project_take(request)
            .map_err(CaptureProjectTakeError::Capture)
    }
}

/// Capture and persist a complete bounded take on the calling worker thread.
pub fn capture_project_take_to_wav(
    request: ProjectTakeRequest,
    path: String,
    state: &AppState,
) -> Result<daw_engine::ProjectTake, String> {
    use crate::commands::filesystem::{new_recording_destination, publish_new_recording};

    #[cfg(test)]
    eprintln!("DIAG body preflight begin {path}");
    let target = new_recording_destination(&path)?;
    #[cfg(test)]
    eprintln!("DIAG body preflight complete {path}");
    let first_frame = request.first_frame;
    let frame_count = request.frame_count as usize;
    let channels = request
        .endpoints
        .len()
        .checked_mul(2)
        .and_then(|count| u16::try_from(count).ok())
        .filter(|count| *count > 0)
        .ok_or("Invalid recording channel count")?;
    #[cfg(test)]
    eprintln!("DIAG body engine admission begin {path}");
    let (ticket, rate) = {
        let mut engine = state.engine.lock().map_err(|_| "EngineLock")?;
        #[cfg(test)]
        eprintln!("DIAG body engine lock acquired {path}");
        let engine = engine.as_mut().ok_or("NoEngine")?;
        let rate = f64::from(engine.sample_rate());
        if !rate.is_finite() || rate <= 0.0 || rate.fract() != 0.0 || rate > f64::from(u32::MAX) {
            return Err("Invalid recording sample rate".into());
        }
        let rate = rate as u32;
        rate.checked_mul(u32::from(channels))
            .and_then(|value| value.checked_mul(4))
            .ok_or("Recording byte rate exceeds WAV limits")?;
        let ticket = engine
            .request_project_take(request)
            .map_err(|error| format!("{error:?}"))?;
        (ticket, rate)
    };
    #[cfg(test)]
    eprintln!("DIAG body ticket wait begin {path}");
    let take = ticket.wait().map_err(|error| format!("{error:?}"))?;
    #[cfg(test)]
    eprintln!("DIAG body ticket complete {path}");
    let frames = take.channels.first().map_or(0, Vec::len);
    if take.first_frame != first_frame
        || frames != frame_count
        || take.channels.len() != usize::from(channels)
        || take
            .channels
            .iter()
            .any(|channel| channel.len() != frame_count)
    {
        return Err("Invalid completed recording channels".into());
    }
    #[cfg(test)]
    eprintln!("DIAG body publication begin {path}");
    publish_new_recording(&path, &target, |file| {
        #[cfg(test)]
        eprintln!("DIAG body wav write begin");
        let spec = hound::WavSpec {
            channels,
            sample_rate: rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut writer = hound::WavWriter::new(std::io::BufWriter::new(file), spec)
            .map_err(|error| error.to_string())?;
        for frame in 0..frames {
            for channel in &take.channels {
                writer
                    .write_sample(channel[frame])
                    .map_err(|error| error.to_string())?;
            }
        }
        #[cfg(test)]
        eprintln!("DIAG body wav finalize begin");
        writer.finalize().map_err(|error| error.to_string())
    })?;
    #[cfg(test)]
    eprintln!("DIAG body publication complete {path}");
    Ok(take)
}

#[cfg(test)]
mod tests {
    use super::*;
    use daw_engine::ProjectTakeEndpoint;

    fn request() -> ProjectTakeRequest {
        ProjectTakeRequest {
            first_frame: 12,
            frame_count: 2,
            endpoints: vec![ProjectTakeEndpoint {
                endpoint: "first".into(),
                left: 0,
                right: 1,
            }],
        }
    }

    #[test]
    fn wav_capture_writes_qualified_routes_and_refuses_loss_or_races() {
        use crate::commands::filesystem::grant_registry::{
            with_grants_for_test, FileGrant, GrantMode,
        };
        use std::time::{Duration, Instant};

        let root = std::env::temp_dir().join(format!("sourdaw-take-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        with_grants_for_test(
            vec![FileGrant {
                canonical: root.clone(),
                mode: GrantMode::ReadWrite,
                recursive: true,
            }],
            || {
                for (case, order) in [
                    ("forward", [0, 1]),
                    ("reverse", [1, 0]),
                    ("skew", [0, 1]),
                    ("race", [0, 1]),
                    ("stale", [0, 1]),
                    ("interrupt", [0, 1]),
                ] {
                    eprintln!("DIAG case {case} fixture begin");
                    let path = root.join(format!("{case}.wav"));
                    let (engine, driver) =
                        daw_engine::capture_lifecycle_fixture_at_rate(64, false, 44_100.0).unwrap();
                    let epoch = engine.instance_id();
                    let state = AppState::default();
                    *state.engine.lock().unwrap() = Some(engine);
                    let request = ProjectTakeRequest {
                        first_frame: 12,
                        frame_count: 2,
                        endpoints: vec![
                            ProjectTakeEndpoint {
                                endpoint: "first".into(),
                                left: 2,
                                right: 0,
                            },
                            ProjectTakeEndpoint {
                                endpoint: "second".into(),
                                left: 1,
                                right: 2,
                            },
                        ],
                    };
                    eprintln!("DIAG case {case} fixture ready");
                    std::thread::scope(|scope| {
                        let mut driver = driver;
                        let path_string = path.to_str().unwrap().to_owned();
                        let state_ref = &state;
                        let worker = scope.spawn(move || {
                            eprintln!("DIAG worker begin");
                            let result =
                                capture_project_take_to_wav(request, path_string, state_ref);
                            eprintln!("DIAG worker returned");
                            result
                        });
                        let deadline = Instant::now() + Duration::from_secs(5);
                        while driver.project_stream_epoch(1).is_none()
                            && !worker.is_finished()
                            && Instant::now() < deadline
                        {
                            driver.service_owner_commands();
                            std::thread::yield_now();
                        }
                        eprintln!("DIAG case {case} owner startup poll ended");
                        assert!(
                            driver.project_stream_epoch(1).is_some(),
                            "capture did not start"
                        );
                        assert_eq!(driver.project_stream_rate(0), Some(44_100.0));
                        assert_eq!(driver.project_stream_rate(1), Some(44_100.0));
                        if case == "race" {
                            std::fs::write(&path, b"existing").unwrap();
                        }
                        if case == "interrupt" {
                            driver.interrupt_project_take();
                        } else {
                            let streams = [
                                driver.project_stream_epoch(0).unwrap(),
                                driver.project_stream_epoch(1).unwrap(),
                            ];
                            let deliveries = if case == "skew" {
                                [(0, 0), (0, 1), (1, 0), (1, 1)]
                            } else {
                                [(order[0], 0), (order[1], 0), (order[0], 1), (order[1], 1)]
                            };
                            for (index, (route, part)) in deliveries.into_iter().enumerate() {
                                let (source, samples): (u64, &[f32]) = match (route, part) {
                                    (0, 0) => (99, &[90.0, 91.0, 92.0, 1.0, 2.0, 3.0]),
                                    (0, _) => (101, &[4.0, 5.0, 6.0, 93.0, 94.0, 95.0]),
                                    (_, 0) => (199, &[80.0, 81.0, 82.0, 7.0, 8.0, 9.0]),
                                    (_, _) => (201, &[10.0, 11.0, 12.0, 83.0, 84.0, 85.0]),
                                };
                                driver
                                    .deliver_project_input(
                                        route,
                                        source,
                                        samples,
                                        epoch,
                                        if case == "stale" {
                                            streams[route] + 1
                                        } else {
                                            streams[route]
                                        },
                                    )
                                    .unwrap();
                                if case == "skew" && index == 1 {
                                    eprintln!("DIAG skew intermediate poll begin");
                                    driver.service_owner_commands();
                                    eprintln!("DIAG skew intermediate poll complete");
                                    assert!(
                                        driver.project_stream_epoch(1).is_some(),
                                        "second stream stopped before delivery"
                                    );
                                    assert!(!worker.is_finished(), "partial take completed");
                                    assert!(!path.exists(), "partial take was published");
                                    assert!(!std::fs::read_dir(&root).unwrap().any(|entry| entry
                                        .unwrap()
                                        .file_name()
                                        .to_string_lossy()
                                        .contains("sourdaw-export-")));
                                }
                            }
                            eprintln!("DIAG case {case} final poll begin");
                            driver.service_owner_commands();
                            eprintln!("DIAG case {case} final poll complete");
                        }
                        let deadline = Instant::now() + Duration::from_secs(5);
                        while !worker.is_finished() && Instant::now() < deadline {
                            std::thread::yield_now();
                        }
                        assert!(worker.is_finished(), "capture worker did not finish");
                        eprintln!("DIAG case {case} join begin");
                        let result = worker.join().unwrap();
                        eprintln!("DIAG case {case} join complete");
                        if case == "forward" || case == "reverse" || case == "skew" {
                            let take = result.unwrap();
                            assert_eq!(take.first_frame, 12);
                            let mut reader = hound::WavReader::open(&path).unwrap();
                            assert_eq!(reader.spec().sample_rate, 44_100);
                            assert_eq!(reader.spec().channels, 4);
                            assert_eq!(reader.spec().bits_per_sample, 32);
                            assert_eq!(reader.spec().sample_format, hound::SampleFormat::Float);
                            assert_eq!(
                                reader
                                    .samples::<f32>()
                                    .collect::<Result<Vec<_>, _>>()
                                    .unwrap(),
                                vec![3.0, 1.0, 8.0, 9.0, 6.0, 4.0, 11.0, 12.0]
                            );
                        } else {
                            let error = result.unwrap_err();
                            match case {
                                "race" => assert_eq!(error, "Recording destination already exists"),
                                "stale" => assert_eq!(error, "UnqualifiedClock"),
                                "interrupt" => assert_eq!(error, "Interrupted"),
                                _ => panic!("unexpected case"),
                            }
                            if case == "race" {
                                assert_eq!(std::fs::read(&path).unwrap(), b"existing");
                            } else {
                                assert!(!path.exists());
                            }
                        }
                        assert!(!std::fs::read_dir(&root).unwrap().any(|entry| entry
                            .unwrap()
                            .file_name()
                            .to_string_lossy()
                            .contains("sourdaw-export-")));
                    });
                    eprintln!("DIAG case {case} scope complete");
                }
                eprintln!("DIAG preflight negatives begin");
                let existing = root.join("existing.wav");
                std::fs::write(&existing, b"keep").unwrap();
                assert_eq!(
                    capture_project_take_to_wav(
                        request(),
                        existing.to_str().unwrap().into(),
                        &AppState::default()
                    )
                    .unwrap_err(),
                    "Recording destination already exists"
                );
                assert_eq!(std::fs::read(existing).unwrap(), b"keep");
                assert_eq!(
                    capture_project_take_to_wav(
                        request(),
                        root.join("bad.txt").to_str().unwrap().into(),
                        &AppState::default()
                    )
                    .unwrap_err(),
                    "Recording path must use .wav extension"
                );

                let invalid_path = root.join("invalid.wav");
                let (engine, _driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
                let state = AppState::default();
                *state.engine.lock().unwrap() = Some(engine);
                let mut invalid = request();
                invalid.endpoints[0].right = invalid.endpoints[0].left;
                assert_eq!(
                    capture_project_take_to_wav(
                        invalid,
                        invalid_path.to_str().unwrap().into(),
                        &state
                    )
                    .unwrap_err(),
                    "InvalidRequest"
                );
                assert!(!invalid_path.exists());

                eprintln!("DIAG refusal fixture begin");
                let refused_path = root.join("refused.wav");
                let (engine, driver) = daw_engine::capture_lifecycle_fixture(64, true).unwrap();
                let state = AppState::default();
                *state.engine.lock().unwrap() = Some(engine);
                std::thread::scope(|scope| {
                    let mut driver = driver;
                    let path = refused_path.to_str().unwrap().to_owned();
                    let state_ref = &state;
                    let worker = scope
                        .spawn(move || capture_project_take_to_wav(request(), path, state_ref));
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while !worker.is_finished() && Instant::now() < deadline {
                        driver.service_owner_commands();
                        std::thread::yield_now();
                    }
                    assert!(
                        worker.is_finished(),
                        "refused capture worker did not finish"
                    );
                    assert_eq!(worker.join().unwrap().unwrap_err(), "UnqualifiedClock");
                });
                assert!(!refused_path.exists());
                eprintln!("DIAG refusal scope complete");
            },
        );
        with_grants_for_test(vec![], || {
            assert_eq!(
                capture_project_take_to_wav(
                    request(),
                    root.join("denied.wav").to_str().unwrap().into(),
                    &AppState::default()
                )
                .unwrap_err(),
                "Path is outside allowed native file roots"
            );
        });
        eprintln!("DIAG test cleanup begin");
        std::fs::remove_dir_all(root).unwrap();
        eprintln!("DIAG test complete");
    }

    #[test]
    fn no_engine_is_explicit() {
        assert!(matches!(
            capture_project_take(request(), &AppState::default()),
            Err(CaptureProjectTakeError::NoEngine)
        ));
    }

    #[test]
    fn invalid_requests_are_refused_before_capture() {
        let (engine, _driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);
        let mut invalid = Vec::new();
        let mut item = request();
        item.frame_count = 0;
        invalid.push(item);
        let mut item = request();
        item.frame_count = 65_537;
        invalid.push(item);
        let mut item = request();
        item.first_frame = 9_007_199_254_740_990;
        invalid.push(item);
        let mut item = request();
        item.endpoints.clear();
        invalid.push(item);
        let mut item = request();
        item.endpoints[0].endpoint.clear();
        invalid.push(item);
        let mut item = request();
        item.endpoints[0].right = 0;
        invalid.push(item);
        let mut item = request();
        item.endpoints.push(item.endpoints[0].clone());
        invalid.push(item);
        let mut item = request();
        item.endpoints.extend([
            ProjectTakeEndpoint {
                endpoint: "b".into(),
                left: 0,
                right: 1,
            },
            ProjectTakeEndpoint {
                endpoint: "c".into(),
                left: 0,
                right: 1,
            },
        ]);
        invalid.push(item);
        for item in invalid {
            assert!(matches!(
                capture_project_take(item, &state),
                Err(CaptureProjectTakeError::Capture(
                    ProjectTakeError::InvalidRequest
                ))
            ));
        }
    }

    #[test]
    fn qualified_two_input_project_take_completes_in_both_delivery_orders() {
        for (order, shift) in [([0, 1], 0), ([1, 0], 0), ([0, 1], 1)] {
            let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
            let epoch = engine.instance_id();
            let state = AppState::default();
            *state.engine.lock().unwrap() = Some(engine);
            let request = ProjectTakeRequest {
                first_frame: 12,
                frame_count: 2,
                endpoints: vec![
                    ProjectTakeEndpoint {
                        endpoint: "first".into(),
                        left: 2,
                        right: 0,
                    },
                    ProjectTakeEndpoint {
                        endpoint: "second".into(),
                        left: 1,
                        right: 2,
                    },
                ],
            };
            let ticket = capture_project_take(request, &state).unwrap();
            driver.service_owner_commands();
            let epochs = [
                driver.project_stream_epoch(0).unwrap(),
                driver.project_stream_epoch(1).unwrap(),
            ];
            for part in 0..2 {
                for route in order {
                    let (source, data): (u64, &[f32]) = match (route, part) {
                        (0, 0) => (99 + shift, &[90.0, 91.0, 92.0, 1.0, 2.0, 3.0]),
                        (0, _) => (101 + shift, &[4.0, 5.0, 6.0, 93.0, 94.0, 95.0]),
                        (_, 0) => (199, &[80.0, 81.0, 82.0, 7.0, 8.0, 9.0]),
                        (_, _) => (201, &[10.0, 11.0, 12.0, 83.0, 84.0, 85.0]),
                    };
                    driver
                        .deliver_project_input(route, source, data, epoch, epochs[route])
                        .unwrap();
                }
            }
            driver.service_owner_commands();
            let take = ticket.wait().unwrap();
            assert_eq!(take.first_frame, 12);
            let expected = vec![
                vec![3.0, 6.0],
                vec![1.0, 4.0],
                vec![8.0, 11.0],
                vec![9.0, 12.0],
            ];
            if shift == 0 {
                assert_eq!(take.channels, expected);
            } else {
                assert_ne!(
                    take.channels, expected,
                    "one-frame source offset must not satisfy the witness"
                );
                assert_eq!(take.channels[0], vec![92.0, 3.0]);
            }
        }
    }

    #[test]
    fn unqualified_backend_refuses_project_take() {
        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, true).unwrap();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);
        let ticket = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        assert_eq!(ticket.wait(), Err(ProjectTakeError::UnqualifiedClock));
    }
    #[test]
    fn unqualified_second_route_refuses_before_any_stream_starts() {
        for endpoint in ["missing", "degraded", "foreign"] {
            let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
            let state = AppState::default();
            *state.engine.lock().unwrap() = Some(engine);
            let mut input = request();
            input.endpoints.push(ProjectTakeEndpoint {
                endpoint: endpoint.into(),
                left: 0,
                right: 1,
            });
            let starts = driver.fixture_start_count();
            let ticket = capture_project_take(input, &state).unwrap();
            driver.service_owner_commands();
            assert_eq!(ticket.wait(), Err(ProjectTakeError::UnqualifiedClock));
            assert_eq!(driver.fixture_start_count(), starts);
            assert!(driver.project_stream_epoch(0).is_none());
        }
    }

    #[test]
    fn dropped_queued_ticket_never_starts_and_next_request_can_start() {
        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);
        let starts = driver.fixture_start_count();
        drop(capture_project_take(request(), &state).unwrap());
        driver.service_owner_commands();
        assert_eq!(driver.fixture_start_count(), starts);
        assert!(driver.project_stream_epoch(0).is_none());
        let ticket = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        assert_eq!(driver.fixture_start_count(), starts + 1);
        driver.interrupt_project_take();
        assert_eq!(ticket.wait(), Err(ProjectTakeError::Interrupted));
    }

    #[test]
    fn invalid_callback_stamp_refuses_partial_capture() {
        for (present, valid, domain, stale_engine) in [
            (false, true, 1, false),
            (true, false, 1, false),
            (true, true, 2, false),
            (true, true, 1, true),
        ] {
            let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
            let epoch = engine.instance_id();
            let state = AppState::default();
            *state.engine.lock().unwrap() = Some(engine);
            let ticket = capture_project_take(request(), &state).unwrap();
            driver.service_owner_commands();
            let stream = driver.project_stream_epoch(0).unwrap();
            driver
                .deliver_project_input(0, 100, &[1.0, 2.0, 3.0], epoch, stream)
                .unwrap();
            driver
                .deliver_project_stamp(
                    0,
                    &[4.0, 5.0, 6.0],
                    present.then_some(daw_engine::audio_thread::ProjectFixtureStamp {
                        source_frame: 101,
                        engine_epoch: if stale_engine { epoch + 1 } else { epoch },
                        stream_epoch: stream,
                        domain_id: domain,
                        valid,
                    }),
                )
                .unwrap();
            driver.service_owner_commands();
            assert_eq!(ticket.wait(), Err(ProjectTakeError::UnqualifiedClock));
            assert!(driver.project_stream_epoch(0).is_none());
        }
    }

    #[test]
    fn stale_reopened_stream_gap_overflow_and_interruption_refuse_then_restart() {
        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let epoch = engine.instance_id();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);
        let first = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        let old_stream = driver.project_stream_epoch(0).unwrap();
        driver.interrupt_project_take();
        assert_eq!(first.wait(), Err(ProjectTakeError::Interrupted));
        let stale = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        let new_stream = driver.project_stream_epoch(0).unwrap();
        assert_ne!(old_stream, new_stream);
        driver
            .deliver_project_input(0, 100, &[1.0, 2.0, 3.0], epoch, old_stream)
            .unwrap();
        driver.service_owner_commands();
        assert_eq!(stale.wait(), Err(ProjectTakeError::UnqualifiedClock));
        let gap = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        let stream = driver.project_stream_epoch(0).unwrap();
        driver
            .deliver_project_input(0, 101, &[4.0, 5.0, 6.0], epoch, stream)
            .unwrap();
        driver.service_owner_commands();
        assert_eq!(gap.wait(), Err(ProjectTakeError::InputFailed));
        let overflow = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        let stream = driver.project_stream_epoch(0).unwrap();
        driver
            .deliver_project_input(0, 100, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], epoch, stream)
            .unwrap();
        driver
            .deliver_project_input(0, 100, &[1.0, 2.0, 3.0], epoch, stream)
            .unwrap();
        driver.service_owner_commands();
        assert_eq!(overflow.wait(), Err(ProjectTakeError::Overflow));
        let clean = capture_project_take(request(), &state).unwrap();
        driver.service_owner_commands();
        let stream = driver.project_stream_epoch(0).unwrap();
        driver
            .deliver_project_input(0, 100, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], epoch, stream)
            .unwrap();
        driver.service_owner_commands();
        assert_eq!(
            clean.wait().unwrap().channels,
            vec![vec![1.0, 4.0], vec![2.0, 5.0]]
        );
    }
}
