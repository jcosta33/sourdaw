use super::*;

/// The widths the host offers, in order. A plugin that declares more
/// channels than the host carries is offered stereo first — the whole
/// reason the host states an arrangement at all — and mono second.
#[test]
fn a_surround_plugin_is_offered_stereo_before_mono() {
    assert_eq!(main_bus_candidates(6), vec![2, 1]);
}

#[test]
fn a_mono_plugin_is_offered_its_own_width_first() {
    assert_eq!(main_bus_candidates(1), vec![1, 2]);
}

/// A direction with no declared bus is offered nothing rather than an
/// arrangement for a bus that does not exist.
#[test]
fn a_direction_with_no_bus_is_offered_no_arrangement() {
    assert!(main_bus_candidates(0).is_empty());
}

/// A VST3 arrangement is a speaker bitmask, and the channel count is the
/// count of speakers in it — not the numeric value, which for mono is a
/// single bit nineteen places up.
#[test]
fn an_arrangement_reports_the_channels_its_speakers_carry() {
    assert_eq!(arrangement_channels(SpeakerArr::kMono), 1);
    assert_eq!(arrangement_channels(SpeakerArr::kStereo), 2);
    assert_eq!(arrangement_channels(SpeakerArr::kEmpty), 0);
    assert_eq!(host_arrangement(1), SpeakerArr::kMono);
    assert_eq!(host_arrangement(2), SpeakerArr::kStereo);
    assert_eq!(host_arrangement(6), SpeakerArr::kEmpty);
}

/// A bus handed no buffers must be flagged silent on every channel, or the
/// plugin is entitled to read the null pointer it was given.
#[test]
fn every_channel_of_an_unfed_bus_is_flagged_silent() {
    assert_eq!(silent_channel_flags(0), 0);
    assert_eq!(silent_channel_flags(1), 0b1);
    assert_eq!(silent_channel_flags(2), 0b11);
    assert_eq!(silent_channel_flags(64), u64::MAX);
    assert_eq!(silent_channel_flags(200), u64::MAX);
}

fn layout(input_channels: usize, output_channels: usize) -> BusLayout {
    BusLayout {
        inputs: vec![BusGeometry {
            channels: input_channels,
            is_main: true,
            default_active: true,
            channels_known: true,
        }],
        outputs: vec![BusGeometry {
            channels: output_channels,
            is_main: true,
            default_active: true,
            channels_known: true,
        }],
    }
}

/// A plugin still on a wider main bus after every offer has nowhere for the
/// host's two channels to go, and passing it two pointers while claiming six
/// channels is how a plugin reads memory the host never allocated.
#[test]
fn a_main_bus_wider_than_the_host_carries_is_refused_by_name() {
    let error = refuse_unfeedable_main_bus(&layout(2, 6), "Wide Reverb")
        .expect_err("six output channels cannot be fed");

    assert_eq!(
        error,
        BusLayoutError::UnfeedableMainBus {
            name: "Wide Reverb".to_string(),
            direction: BusDirection::Output,
            channels: 6,
        }
    );
    assert_eq!(
        error.to_string(),
        "[VST3] 'Wide Reverb' refused every main audio bus arrangement this host can feed: \
         its main output bus runs 6 channels, and the host carries mono or stereo"
    );
}

#[test]
fn mono_and_stereo_main_buses_are_accepted_and_a_missing_one_is_not_an_error() {
    assert!(refuse_unfeedable_main_bus(&layout(2, 2), "Stereo").is_ok());
    assert!(refuse_unfeedable_main_bus(&layout(1, 1), "Mono").is_ok());
    assert!(
        refuse_unfeedable_main_bus(&layout(0, 2), "Instrument").is_ok(),
        "an instrument declares no audio input bus"
    );
}

/// The bus the host feeds is the one the plugin marked main, and its width
/// is what a block maps the host's scratch onto.
#[test]
fn the_main_bus_width_is_read_from_the_bus_the_plugin_marked_main() {
    let with_sidechain = BusLayout {
        inputs: vec![
            BusGeometry {
                channels: 2,
                is_main: true,
                default_active: true,
                channels_known: true,
            },
            BusGeometry {
                channels: 1,
                is_main: false,
                default_active: false,
                channels_known: true,
            },
        ],
        outputs: Vec::new(),
    };

    assert_eq!(with_sidechain.main_input_channels(), 2);
    assert_eq!(
        with_sidechain.main_output_channels(),
        0,
        "a direction with no bus has no main width"
    );
}
