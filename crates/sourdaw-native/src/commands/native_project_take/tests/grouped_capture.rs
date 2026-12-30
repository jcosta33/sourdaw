use super::*;

#[test]
fn grouped_tracks_share_one_qualified_input_and_keep_request_order() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };

    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let epoch = engine.instance_id();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let request = GroupedProjectTakeRequest {
        first_frame: 12,
        frame_count: 128,
        routes: (0..32)
            .map(|channel| GroupedProjectTakeRoute {
                track_id: format!("track-{channel}"),
                endpoint: "wide-first".into(),
                selection: ProjectTakeSelection::Mono(channel),
            })
            .collect(),
    };
    let opens = driver.fixture_open_count();
    let starts = driver.fixture_start_count();
    let ticket = capture_grouped_project_take(request, &state).unwrap();
    driver.service_owner_commands();
    assert_eq!(driver.fixture_open_count(), opens + 1);
    assert_eq!(driver.fixture_start_count(), starts + 1);
    let stream = driver.project_stream_epoch(0).unwrap();
    let data: Vec<f32> = (0..128)
        .flat_map(|frame| (0..32).map(move |channel| (frame * 32 + channel) as f32))
        .collect();
    driver
        .deliver_project_input(0, 100, &data, epoch, stream)
        .unwrap();
    driver.service_owner_commands();
    let take = ticket.wait().unwrap();
    assert_eq!(take.first_frame, 12);
    assert_eq!(take.tracks.len(), 32);
    for (channel, track) in take.tracks.iter().enumerate() {
        assert_eq!(track.track_id, format!("track-{channel}"));
        assert_eq!(track.channels.len(), 1);
        let expected: Vec<f32> = (0..128)
            .map(|frame| (frame * 32 + channel) as f32)
            .collect();
        assert_eq!(track.channels[0], expected);
    }
}

#[test]
fn grouped_inputs_keep_track_and_stereo_order_across_skewed_blocks() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, mut driver) =
        daw_engine::capture_lifecycle_fixture_at_rate(64, false, 44_100.0).unwrap();
    let epoch = engine.instance_id();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let routes = vec![
        GroupedProjectTakeRoute {
            track_id: "a".into(),
            endpoint: "wide-first".into(),
            selection: ProjectTakeSelection::Stereo(2, 0),
        },
        GroupedProjectTakeRoute {
            track_id: "b".into(),
            endpoint: "wide-second".into(),
            selection: ProjectTakeSelection::Mono(1),
        },
        GroupedProjectTakeRoute {
            track_id: "c".into(),
            endpoint: "wide-first".into(),
            selection: ProjectTakeSelection::Mono(2),
        },
    ];
    let starts = driver.fixture_start_count();
    let opens = driver.fixture_open_count();
    let ticket = capture_grouped_project_take(
        GroupedProjectTakeRequest {
            first_frame: 13,
            frame_count: 128,
            routes,
        },
        &state,
    )
    .unwrap();
    driver.service_owner_commands();
    assert_eq!(driver.fixture_open_count(), opens + 2);
    assert_eq!(driver.fixture_start_count(), starts + 2);
    assert_eq!(driver.project_stream_rate(0), Some(44_100.0));
    assert_eq!(driver.project_stream_rate(1), Some(44_100.0));
    let streams = [
        driver.project_stream_epoch(0).unwrap(),
        driver.project_stream_epoch(1).unwrap(),
    ];
    for (route, source, start, frames) in [
        (1, 200, 0, 128),
        (0, 100, 0, 128),
        (0, 228, 128, 2),
        (1, 328, 128, 2),
    ] {
        let data: Vec<f32> = (start..start + frames)
            .flat_map(|frame| {
                (0..32).map(move |channel| (route * 100_000 + frame * 32 + channel) as f32)
            })
            .collect();
        driver
            .deliver_project_input(route, source, &data, epoch, streams[route])
            .unwrap();
        driver.service_owner_commands();
        driver.render(64).unwrap();
    }
    driver.service_owner_commands();
    let take = ticket.wait().unwrap();
    assert_eq!(take.first_frame, 13);
    assert_eq!(
        take.tracks
            .iter()
            .map(|track| track.track_id.as_str())
            .collect::<Vec<_>>(),
        vec!["a", "b", "c"]
    );
    let channel = |route: usize, input: usize| {
        (1..129)
            .map(|frame| (route * 100_000 + frame * 32 + input) as f32)
            .collect::<Vec<_>>()
    };
    assert_eq!(take.tracks[0].channels, vec![channel(0, 2), channel(0, 0)]);
    assert_eq!(take.tracks[1].channels, vec![channel(1, 1)]);
    assert_eq!(take.tracks[2].channels, vec![channel(0, 2)]);
}

#[test]
fn grouped_invalid_requests_are_rejected_before_opening() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let route = |id: &str, endpoint: &str, selection| GroupedProjectTakeRoute {
        track_id: id.into(),
        endpoint: endpoint.into(),
        selection,
    };
    let base = || GroupedProjectTakeRequest {
        first_frame: 12,
        frame_count: 2,
        routes: vec![route("a", "first", ProjectTakeSelection::Mono(0))],
    };
    let mut cases = Vec::new();
    let mut item = base();
    item.routes.clear();
    cases.push(item);
    let mut item = base();
    item.frame_count = 0;
    cases.push(item);
    let mut item = base();
    item.frame_count = 65_537;
    cases.push(item);
    let mut item = base();
    item.first_frame = 9_007_199_254_740_990;
    cases.push(item);
    let mut item = base();
    item.routes[0].track_id.clear();
    cases.push(item);
    let mut item = base();
    item.routes[0].endpoint.clear();
    cases.push(item);
    let mut item = base();
    item.routes
        .push(route("a", "second", ProjectTakeSelection::Mono(1)));
    cases.push(item);
    let mut item = base();
    item.routes[0].selection = ProjectTakeSelection::Stereo(0, 0);
    cases.push(item);
    let mut item = base();
    item.routes.extend([
        route("b", "second", ProjectTakeSelection::Mono(0)),
        route("c", "third", ProjectTakeSelection::Mono(0)),
    ]);
    cases.push(item);
    let mut item = base();
    item.routes = (0..16)
        .map(|i| {
            route(
                &format!("{i}"),
                "wide-first",
                ProjectTakeSelection::Stereo(0, 1),
            )
        })
        .collect();
    item.routes
        .push(route("extra", "wide-first", ProjectTakeSelection::Mono(0)));
    cases.push(item);
    let opens = driver.fixture_open_count();
    for request in cases {
        assert!(matches!(
            capture_grouped_project_take(request, &state),
            Err(CaptureProjectTakeError::Capture(
                ProjectTakeError::InvalidRequest
            ))
        ));
    }
    assert_eq!(driver.fixture_open_count(), opens);
}

#[test]
fn grouped_32_mono_tracks_keep_order_on_two_inputs() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let epoch = engine.instance_id();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let routes = (0..32)
        .map(|channel| GroupedProjectTakeRoute {
            track_id: format!("track-{channel}"),
            endpoint: if channel % 2 == 0 {
                "wide-first"
            } else {
                "wide-second"
            }
            .into(),
            selection: ProjectTakeSelection::Mono(channel),
        })
        .collect();
    let opens = driver.fixture_open_count();
    let starts = driver.fixture_start_count();
    let ticket = capture_grouped_project_take(
        GroupedProjectTakeRequest {
            first_frame: 13,
            frame_count: 128,
            routes,
        },
        &state,
    )
    .unwrap();
    driver.service_owner_commands();
    assert_eq!(driver.fixture_open_count(), opens + 2);
    assert_eq!(driver.fixture_start_count(), starts + 2);
    let streams = [
        driver.project_stream_epoch(0).unwrap(),
        driver.project_stream_epoch(1).unwrap(),
    ];
    for (route, source, offset) in [(1, 200, 0), (0, 100, 0), (1, 328, 128), (0, 228, 128)] {
        let data = (offset..offset + 128)
            .flat_map(|frame| {
                (0..32).map(move |channel| (route * 100_000 + frame * 32 + channel) as f32)
            })
            .collect::<Vec<_>>();
        driver
            .deliver_project_input(route, source, &data, epoch, streams[route])
            .unwrap();
    }
    driver.service_owner_commands();
    let take = ticket.wait().unwrap();
    assert_eq!(take.first_frame, 13);
    assert_eq!(take.tracks.len(), 32);
    for (channel, track) in take.tracks.iter().enumerate() {
        assert_eq!(track.track_id, format!("track-{channel}"));
        let expected = (1..129)
            .map(|frame| ((channel % 2) * 100_000 + frame * 32 + channel) as f32)
            .collect::<Vec<_>>();
        assert_eq!(track.channels, vec![expected]);
    }
}

#[test]
fn grouped_unqualified_or_out_of_width_input_never_starts_streams() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    for (endpoint, channel, expected) in [
        ("missing", 0, ProjectTakeError::UnqualifiedClock),
        ("degraded", 0, ProjectTakeError::UnqualifiedClock),
        ("foreign", 0, ProjectTakeError::UnqualifiedClock),
        ("wide-second", 32, ProjectTakeError::InvalidRequest),
    ] {
        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);
        let request = GroupedProjectTakeRequest {
            first_frame: 12,
            frame_count: 2,
            routes: vec![
                GroupedProjectTakeRoute {
                    track_id: "first".into(),
                    endpoint: "wide-first".into(),
                    selection: ProjectTakeSelection::Mono(0),
                },
                GroupedProjectTakeRoute {
                    track_id: "second".into(),
                    endpoint: endpoint.into(),
                    selection: ProjectTakeSelection::Mono(channel),
                },
            ],
        };
        let starts = driver.fixture_start_count();
        let ticket = capture_grouped_project_take(request, &state).unwrap();
        driver.service_owner_commands();
        assert_eq!(ticket.wait(), Err(expected));
        assert_eq!(driver.fixture_start_count(), starts);
    }
}

#[test]
fn grouped_cancel_stale_gap_and_overflow_refuse_then_reopen() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let epoch = engine.instance_id();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let request = || GroupedProjectTakeRequest {
        first_frame: 12,
        frame_count: 2,
        routes: vec![
            GroupedProjectTakeRoute {
                track_id: "a".into(),
                endpoint: "first".into(),
                selection: ProjectTakeSelection::Mono(0),
            },
            GroupedProjectTakeRoute {
                track_id: "b".into(),
                endpoint: "first".into(),
                selection: ProjectTakeSelection::Mono(2),
            },
        ],
    };
    let cancelled = capture_grouped_project_take(request(), &state).unwrap();
    driver.service_owner_commands();
    let old = driver.project_stream_epoch(0).unwrap();
    drop(cancelled);
    driver.service_owner_commands();
    assert!(driver.project_stream_epoch(0).is_none());
    let stale = capture_grouped_project_take(request(), &state).unwrap();
    driver.service_owner_commands();
    let stream = driver.project_stream_epoch(0).unwrap();
    assert_ne!(old, stream);
    driver
        .deliver_project_input(0, 100, &[1.0, 2.0, 3.0], epoch, old)
        .unwrap();
    driver.service_owner_commands();
    assert_eq!(stale.wait(), Err(ProjectTakeError::UnqualifiedClock));
    let gap = capture_grouped_project_take(request(), &state).unwrap();
    driver.service_owner_commands();
    let stream = driver.project_stream_epoch(0).unwrap();
    driver
        .deliver_project_input(0, 101, &[1.0, 2.0, 3.0], epoch, stream)
        .unwrap();
    driver.service_owner_commands();
    assert_eq!(gap.wait(), Err(ProjectTakeError::InputFailed));
    let overflow = capture_grouped_project_take(request(), &state).unwrap();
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
    let clean = capture_grouped_project_take(request(), &state).unwrap();
    driver.service_owner_commands();
    let stream = driver.project_stream_epoch(0).unwrap();
    driver
        .deliver_project_input(0, 100, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], epoch, stream)
        .unwrap();
    driver.service_owner_commands();
    let take = clean.wait().unwrap();
    assert_eq!(take.tracks[0].channels, vec![vec![1.0, 4.0]]);
    assert_eq!(take.tracks[1].channels, vec![vec![3.0, 6.0]]);
}

#[test]
fn grouped_refused_backend_starts_no_input() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, true).unwrap();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let request = GroupedProjectTakeRequest {
        first_frame: 12,
        frame_count: 2,
        routes: vec![GroupedProjectTakeRoute {
            track_id: "a".into(),
            endpoint: "first".into(),
            selection: ProjectTakeSelection::Mono(0),
        }],
    };
    let starts = driver.fixture_start_count();
    let ticket = capture_grouped_project_take(request, &state).unwrap();
    driver.service_owner_commands();
    assert_eq!(ticket.wait(), Err(ProjectTakeError::UnqualifiedClock));
    assert_eq!(driver.fixture_start_count(), starts);
}

#[test]
fn grouped_partial_capture_refuses_stale_second_endpoint() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let epoch = engine.instance_id();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let request = GroupedProjectTakeRequest {
        first_frame: 12,
        frame_count: 2,
        routes: vec![
            GroupedProjectTakeRoute {
                track_id: "a".into(),
                endpoint: "first".into(),
                selection: ProjectTakeSelection::Mono(0),
            },
            GroupedProjectTakeRoute {
                track_id: "b".into(),
                endpoint: "second".into(),
                selection: ProjectTakeSelection::Mono(1),
            },
        ],
    };
    let ticket = capture_grouped_project_take(request, &state).unwrap();
    driver.service_owner_commands();
    let first = driver.project_stream_epoch(0).unwrap();
    let second = driver.project_stream_epoch(1).unwrap();
    driver
        .deliver_project_input(0, 100, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], epoch, first)
        .unwrap();
    driver.service_owner_commands();
    driver
        .deliver_project_input(1, 200, &[1.0, 2.0, 3.0], epoch, second + 1)
        .unwrap();
    driver.service_owner_commands();
    assert_eq!(ticket.wait(), Err(ProjectTakeError::UnqualifiedClock));
    assert!(driver.project_stream_epoch(0).is_none());
}

#[test]
fn grouped_and_legacy_take_share_the_same_busy_owner() {
    use daw_engine::{
        GroupedProjectTakeRequest, GroupedProjectTakeRoute, ProjectTakeSelection,
    };
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let grouped = || GroupedProjectTakeRequest {
        first_frame: 12,
        frame_count: 2,
        routes: vec![GroupedProjectTakeRoute {
            track_id: "a".into(),
            endpoint: "first".into(),
            selection: ProjectTakeSelection::Mono(0),
        }],
    };
    let first = capture_grouped_project_take(grouped(), &state).unwrap();
    driver.service_owner_commands();
    let second = capture_project_take(request(), &state).unwrap();
    driver.service_owner_commands();
    assert_eq!(second.wait(), Err(ProjectTakeError::Busy));
    driver.interrupt_project_take();
    assert_eq!(first.wait(), Err(ProjectTakeError::Interrupted));
    let first = capture_project_take(request(), &state).unwrap();
    driver.service_owner_commands();
    let second = capture_grouped_project_take(grouped(), &state).unwrap();
    driver.service_owner_commands();
    assert_eq!(second.wait(), Err(ProjectTakeError::Busy));
    driver.interrupt_project_take();
    assert_eq!(first.wait(), Err(ProjectTakeError::Interrupted));
}
