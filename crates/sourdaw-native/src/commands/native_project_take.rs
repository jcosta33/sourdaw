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
