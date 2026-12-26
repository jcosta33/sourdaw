//! Bounded native project take requests.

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

pub fn capture_grouped_project_take(
    request: daw_engine::GroupedProjectTakeRequest,
    state: &AppState,
) -> Result<daw_engine::GroupedProjectTakeTicket, CaptureProjectTakeError> {
    let mut engine = state
        .engine
        .lock()
        .map_err(|_| CaptureProjectTakeError::EngineLock)?;
    engine
        .as_mut()
        .ok_or(CaptureProjectTakeError::NoEngine)?
        .request_grouped_project_take(request)
        .map_err(CaptureProjectTakeError::Capture)
}

#[cfg(test)]
mod tests {
    use super::*;
    use daw_engine::ProjectTakeEndpoint;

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
        let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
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
