//! Resolving VST3 detector inputs by stable port name rather than bus index.

use super::*;

#[test]
fn resolve_detector_input_by_name_matches_unique_mono_aux_regardless_of_bus_index() {
    let forward = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kStereo),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    *forward.custom_input_names.lock().unwrap() = vec![
        Some("Main"),
        Some("Key A"),
        Some("Key B"),
        Some("StereoAux"),
    ];

    let forward_wrapper = load(&forward, COMBINED_CID);
    let forward_ports = forward_wrapper.audio_ports().expect("settled layout");
    let forward_key_b = forward_wrapper
        .resolve_detector_input_by_name("Key B")
        .expect("unique mono aux port resolves by name");
    assert_eq!(
        forward_ports[2].availability,
        Ok(AudioPortIdentity::Vst3Live(forward_key_b))
    );
    assert!(forward_wrapper
        .resolve_detector_input_by_name("Key A")
        .is_some());
    assert!(forward_wrapper.resolve_detector_input_by_name("").is_none());
    assert!(forward_wrapper
        .resolve_detector_input_by_name("Missing")
        .is_none());
    assert!(forward_wrapper
        .resolve_detector_input_by_name("Main")
        .is_none());
    assert!(forward_wrapper
        .resolve_detector_input_by_name("StereoAux")
        .is_none());

    // Reorder the input buses so "Key B" sits at row 0 ahead of "Main".
    let reordered = FakeState::with_buses(
        vec![
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    *reordered.custom_input_names.lock().unwrap() =
        vec![Some("Key B"), Some("Main"), Some("Key A")];

    let reordered_wrapper = load(&reordered, COMBINED_CID);
    let reordered_ports = reordered_wrapper.audio_ports().expect("settled layout");
    let reordered_key_b = reordered_wrapper
        .resolve_detector_input_by_name("Key B")
        .expect("reordered unique mono aux port resolves by name");
    assert_eq!(
        reordered_ports[0].availability,
        Ok(AudioPortIdentity::Vst3Live(reordered_key_b))
    );

    // Duplicate mono aux names are ambiguous and must return None.
    let duplicate = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    *duplicate.custom_input_names.lock().unwrap() =
        vec![Some("Main"), Some("Shared"), Some("Shared")];

    let duplicate_wrapper = load(&duplicate, COMBINED_CID);
    assert!(duplicate_wrapper
        .resolve_detector_input_by_name("Shared")
        .is_none());
}

#[test]
fn resolve_and_prepare_detector_input_by_name_works_in_offline_mode() {
    let forward = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kStereo),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    *forward.custom_input_names.lock().unwrap() = vec![
        Some("Main"),
        Some("Key A"),
        Some("Key B"),
        Some("StereoAux"),
    ];

    let mut forward_wrapper = load_in_mode(&forward, COMBINED_CID, ProcessMode::Offline);
    let forward_key_b = forward_wrapper
        .resolve_detector_input_by_name("Key B")
        .expect("unique mono aux port resolves by name in offline mode");
    let forward_prepared = forward_wrapper
        .prepare_detector_input(forward_key_b)
        .expect("prepare_detector_input does not fail")
        .expect("prepare_detector_input activates Key B in offline mode");
    assert!(forward_wrapper.has_detector_input(forward_prepared.identity()));

    assert!(forward_wrapper
        .resolve_detector_input_by_name("Missing")
        .is_none());
    assert!(forward_wrapper.resolve_detector_input_by_name("").is_none());
    assert!(forward_wrapper
        .resolve_detector_input_by_name("Main")
        .is_none());
    assert!(forward_wrapper
        .resolve_detector_input_by_name("StereoAux")
        .is_none());

    let reordered = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    *reordered.custom_input_names.lock().unwrap() =
        vec![Some("Main"), Some("Key B"), Some("Key A")];

    let mut reordered_wrapper = load_in_mode(&reordered, COMBINED_CID, ProcessMode::Offline);
    let reordered_key_b = reordered_wrapper
        .resolve_detector_input_by_name("Key B")
        .expect("reordered unique mono aux port resolves by name in offline mode");
    let reordered_prepared = reordered_wrapper
        .prepare_detector_input(reordered_key_b)
        .expect("prepare_detector_input does not fail on reordered layout")
        .expect("prepare_detector_input activates Key B on reordered layout");
    assert!(reordered_wrapper.has_detector_input(reordered_prepared.identity()));

    let duplicate = FakeState::with_buses(
        vec![
            FakeBus::main(SpeakerArr::kStereo),
            FakeBus::aux(SpeakerArr::kMono),
            FakeBus::aux(SpeakerArr::kMono),
        ],
        vec![FakeBus::main(SpeakerArr::kStereo)],
    );
    *duplicate.custom_input_names.lock().unwrap() =
        vec![Some("Main"), Some("Shared"), Some("Shared")];

    let duplicate_wrapper = load_in_mode(&duplicate, COMBINED_CID, ProcessMode::Offline);
    assert!(duplicate_wrapper
        .resolve_detector_input_by_name("Shared")
        .is_none());
}
