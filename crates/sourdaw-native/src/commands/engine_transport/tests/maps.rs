use daw_engine::scheduler::{GraphCommand, LoopInstallMode};
use daw_engine::transport_map::{AuthoredLoopBounds, TransportMapError};

use super::super::wire::AuthoredLoopBoundsPayload;
use super::super::{
    transport_maps_commands, LoopRegionPayload, TempoSegmentPayload, TransportMapsPayload,
    TransportMapsRefusal,
};
use super::support::maps_payload;

/// The renderer sends seconds; the engine grid is frames. A conversion done
/// against anything but the engine's own rate lands the map on the wrong
/// samples, and every number on this payload is a `f64` so the mistake would
/// serialize and render without complaint.
#[test]
fn seconds_become_frames_against_the_engines_own_sample_rate() {
    let (ops, applied) =
        transport_maps_commands(&maps_payload(), 44_100.0).expect("maps should build");

    assert_eq!(applied.sample_rate, 44_100.0);
    assert_eq!(applied.tempo_segments, 2);
    assert_eq!(applied.time_signature_segments, 1);
    assert!(applied.loop_enabled);

    let [GraphCommand::SetTransportMaps(maps), GraphCommand::SetLoopRegion(region)] =
        ops.as_slice()
    else {
        panic!("legacy maps should precede their loop region");
    };
    assert_eq!(region.start_frame, 44_100);
    assert_eq!(region.end_frame, 132_300);
    // The second tempo segment starts at 2s, so the frame just before it
    // still reads the first tempo and the frame at it reads the second.
    assert_eq!(maps.tempo.tempo_at(88_199), 120.0);
    assert_eq!(maps.tempo.tempo_at(88_200), 90.0);
    assert_eq!(maps.time_signature.at(0), (7, 8));
}

#[test]
fn authored_loop_bounds_are_validated_and_installed_with_maps() {
    let mut payload = maps_payload();
    payload.loop_region.as_mut().unwrap().authored_bounds = Some(AuthoredLoopBoundsPayload {
        start_beat: 2.0,
        end_beat: 6.0,
    });
    let (ops, _) = transport_maps_commands(&payload, 48_000.0).unwrap();
    let Some(GraphCommand::InstallTransportMaps {
        authored_loop,
        mode,
        ..
    }) = ops.first()
    else {
        panic!("combined install expected");
    };
    assert_eq!(*authored_loop, AuthoredLoopBounds::new(2.0, 6.0));
    assert_eq!(*mode, LoopInstallMode::KeepFrame);
    payload.loop_region.as_mut().unwrap().authored_bounds = Some(AuthoredLoopBoundsPayload {
        start_beat: 6.0,
        end_beat: 2.0,
    });
    assert!(matches!(
        transport_maps_commands(&payload, 48_000.0),
        Err(TransportMapsRefusal::InvalidAuthoredLoop)
    ));
}

/// A loop shorter than the engine's floor is held but not honoured, so the
/// applied report must say so rather than echoing the caller's `enabled`.
#[test]
fn a_loop_too_short_to_honour_is_reported_as_not_looping() {
    let payload = TransportMapsPayload {
        loop_region: Some(LoopRegionPayload {
            enabled: true,
            start_seconds: 1.0,
            end_seconds: 1.000_01,
            authored_bounds: None,
        }),
        ..maps_payload()
    };

    let (_, applied) = transport_maps_commands(&payload, 48_000.0).expect("maps should build");

    assert!(!applied.loop_enabled);
}

#[test]
fn a_map_the_engine_refuses_names_which_map_it_was() {
    let payload = TransportMapsPayload {
        tempo: vec![TempoSegmentPayload {
            start_seconds: 1.0,
            beats_per_minute: 120.0,
        }],
        ..maps_payload()
    };

    let Err(error) = transport_maps_commands(&payload, 48_000.0) else {
        panic!("a map that does not start at zero is unusable");
    };

    assert_eq!(
        error,
        TransportMapsRefusal::UnusableTempo(TransportMapError::DoesNotStartAtZero)
    );
    assert_eq!(
        error.to_string(),
        "tempo map is unusable: a transport map's first segment must start at frame 0"
    );
}

/// Segments past the frame range must be refused by the conversion itself,
/// naming the field. Pre-fix this payload was refused too — but only by
/// accident of structure: both later starts saturated to `u64::MAX`, and
/// `TempoMap::new` rejected the collapsed map for breaking its
/// strictly-increasing-frames rule, an error that names no range breach.
/// The assertion below pins the conversion's own refusal.
#[test]
fn a_map_with_segments_past_the_frame_range_is_refused() {
    let payload = TransportMapsPayload {
        tempo: vec![
            TempoSegmentPayload {
                start_seconds: 0.0,
                beats_per_minute: 120.0,
            },
            TempoSegmentPayload {
                start_seconds: 1e30,
                beats_per_minute: 90.0,
            },
            TempoSegmentPayload {
                start_seconds: 2e30,
                beats_per_minute: 60.0,
            },
        ],
        ..maps_payload()
    };

    let Err(error) = transport_maps_commands(&payload, 48_000.0) else {
        panic!("segments past the frame range must refuse the whole map");
    };

    assert_eq!(
        error.to_string(),
        "tempo segment start exceeds the frame range"
    );
}
