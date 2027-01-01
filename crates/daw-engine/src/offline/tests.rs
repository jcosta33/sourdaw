mod cancellation;
mod compensation;
mod rendering;

use super::*;
use crate::plugin_slot::TransportState;
use crate::timeline::{
    AutomationEvent, AutomationTarget, AutomationWrite, ClipPlacement, ClipPlayback, RampShape,
    TimelineClip, TimelineTrack,
};

fn playing_transport() -> TransportState {
    TransportState {
        is_playing: true,
        ..TransportState::default()
    }
}

fn clip_and_gain_commands() -> Vec<GraphCommand> {
    let placement = ClipPlacement {
        start_frame: 0,
        source_offset_frames: 0,
        length_frames: 1024,
    };
    vec![
        GraphCommand::AddTrack(TimelineTrack::new(1)),
        GraphCommand::AddClip(
            1,
            TimelineClip::new(
                7,
                vec![0.5; 1024].into(),
                vec![0.5; 1024].into(),
                placement,
                ClipPlayback::at_gain(1.0),
            ),
        ),
        GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(1),
            write: AutomationWrite::Replace(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.5,
                shape: RampShape::Step,
            }),
        },
        GraphCommand::SetTransport(playing_transport()),
    ]
}
