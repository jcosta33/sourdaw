use super::*;
use daw_engine::ProjectTakeEndpoint;

mod grouped_capture;
mod take_lifecycle;
mod wav_capture;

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
