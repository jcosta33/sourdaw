use super::*;

struct ScopedCaptureFixture<'a> {
    state: &'a AppState,
    driver: daw_engine::CaptureLifecycleDriver,
}

impl Drop for ScopedCaptureFixture<'_> {
    fn drop(&mut self) {
        // Driver teardown reclaims the graph synchronously and waits for the command producer to disconnect.
        let engine = self
            .state
            .engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();

        drop(engine);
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
                std::thread::scope(|scope| {
                    let mut fixture = ScopedCaptureFixture {
                        state: &state,
                        driver,
                    };
                    let path_string = path.to_str().unwrap().to_owned();
                    let state_ref = &state;
                    let worker = scope.spawn(move || {
                        capture_project_take_to_wav(request, path_string, state_ref)
                    });
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while fixture.driver.project_stream_epoch(1).is_none()
                        && !worker.is_finished()
                        && Instant::now() < deadline
                    {
                        fixture.driver.service_owner_commands();
                        std::thread::yield_now();
                    }
                    assert!(
                        fixture.driver.project_stream_epoch(1).is_some(),
                        "capture did not start"
                    );
                    assert_eq!(fixture.driver.project_stream_rate(0), Some(44_100.0));
                    assert_eq!(fixture.driver.project_stream_rate(1), Some(44_100.0));
                    if case == "race" {
                        std::fs::write(&path, b"existing").unwrap();
                    }
                    if case == "interrupt" {
                        fixture.driver.interrupt_project_take();
                    } else {
                        let streams = [
                            fixture.driver.project_stream_epoch(0).unwrap(),
                            fixture.driver.project_stream_epoch(1).unwrap(),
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
                            fixture
                                .driver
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
                                fixture.driver.service_owner_commands();
                                assert!(
                                    fixture.driver.project_stream_epoch(1).is_some(),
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
                        fixture.driver.service_owner_commands();
                    }
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while !worker.is_finished() && Instant::now() < deadline {
                        std::thread::yield_now();
                    }
                    assert!(worker.is_finished(), "capture worker did not finish");
                    let result = worker.join().unwrap();
                    if case == "forward" || case == "reverse" || case == "skew" {
                        let take = result.unwrap();
                        assert_eq!(take.first_frame, 12);
                        let mut reader = hound::WavReader::open(&path).unwrap();
                        assert_eq!(reader.spec().sample_rate, 44_100);
                        assert_eq!(reader.spec().channels, 4);
                        assert_eq!(reader.spec().bits_per_sample, 32);
                        assert_eq!(reader.spec().sample_format, hound::SampleFormat::Float);
                        assert_eq!(reader.len(), 8);
                        assert_eq!(
                            reader
                                .samples::<f32>()
                                .take(9)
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
            }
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

            let refused_path = root.join("refused.wav");
            let (engine, driver) = daw_engine::capture_lifecycle_fixture(64, true).unwrap();
            let state = AppState::default();
            *state.engine.lock().unwrap() = Some(engine);
            std::thread::scope(|scope| {
                let mut fixture = ScopedCaptureFixture {
                    state: &state,
                    driver,
                };
                let path = refused_path.to_str().unwrap().to_owned();
                let state_ref = &state;
                let worker = scope
                    .spawn(move || capture_project_take_to_wav(request(), path, state_ref));
                let deadline = Instant::now() + Duration::from_secs(5);
                while !worker.is_finished() && Instant::now() < deadline {
                    fixture.driver.service_owner_commands();
                    std::thread::yield_now();
                }
                assert!(
                    worker.is_finished(),
                    "refused capture worker did not finish"
                );
                assert_eq!(worker.join().unwrap().unwrap_err(), "UnqualifiedClock");
            });
            assert!(!refused_path.exists());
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
    std::fs::remove_dir_all(root).unwrap();
}
