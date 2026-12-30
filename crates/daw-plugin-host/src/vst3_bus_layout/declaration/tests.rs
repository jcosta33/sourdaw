use super::super::negotiation::requested_arrangements;
use super::*;

fn declared(channels: usize, is_main: bool, arrangement: SpeakerArrangement) -> DeclaredBus {
    DeclaredBus {
        description: None,
        channels,
        channels_known: true,
        is_main,
        default_active: is_main,
        arrangement,
    }
}

/// Only the first `kMain` bus per direction may stay main; any further
/// `kMain` bus is demoted so arrangement negotiation and scratch mapping
/// never treat two buses as main.
#[test]
fn normalize_main_bus_keeps_only_the_first_main_bus_and_falls_back_to_bus_zero() {
    let mut multi_main = vec![
        declared(2, true, SpeakerArr::kStereo),
        declared(6, true, silent_channel_flags(6)),
        declared(2, true, SpeakerArr::kStereo),
    ];
    normalize_main_bus(&mut multi_main);
    assert_eq!(
        multi_main.iter().map(|bus| bus.is_main).collect::<Vec<_>>(),
        vec![true, false, false]
    );

    let mut aux_then_multi_main = vec![
        declared(1, false, SpeakerArr::kMono),
        declared(2, true, SpeakerArr::kStereo),
        declared(2, true, SpeakerArr::kStereo),
    ];
    normalize_main_bus(&mut aux_then_multi_main);
    assert_eq!(
        aux_then_multi_main
            .iter()
            .map(|bus| bus.is_main)
            .collect::<Vec<_>>(),
        vec![false, true, false]
    );

    let mut no_main = vec![
        declared(2, false, SpeakerArr::kStereo),
        declared(1, false, SpeakerArr::kMono),
    ];
    normalize_main_bus(&mut no_main);
    assert_eq!(
        no_main.iter().map(|bus| bus.is_main).collect::<Vec<_>>(),
        vec![true, false]
    );

    let mut empty: Vec<DeclaredBus> = Vec::new();
    normalize_main_bus(&mut empty);
    assert!(empty.is_empty());
}

/// Even if unnormalized declarations reach `requested_arrangements` or
/// `build_accepted_geometry`, only the first main bus is negotiated or
/// marked main in the frozen `BusGeometry`.
#[test]
fn negotiation_and_accepted_geometry_enforce_one_main_bus() {
    let six_ch = silent_channel_flags(6);
    let unnormalized = vec![
        declared(2, true, SpeakerArr::kStereo),
        declared(6, true, six_ch),
    ];

    assert_eq!(
        requested_arrangements(&unnormalized, Some(1)),
        vec![SpeakerArr::kMono, six_ch]
    );

    let (geometry, _) =
        build_accepted_geometry(&unnormalized, BusDirection::Input, |index| match index {
            0 => Some(SpeakerArr::kStereo),
            1 => Some(six_ch),
            _ => None,
        });
    assert_eq!(
        geometry,
        vec![
            BusGeometry {
                channels: 2,
                is_main: true,
                default_active: true,
                channels_known: true,
            },
            BusGeometry {
                channels: 6,
                is_main: false,
                default_active: true,
                channels_known: true,
            },
        ]
    );
}
