//! Sample acquisition: incarnation fencing across replacement and the load
//! result the TypeScript boundary reads.

use super::*;

#[test]
fn unpolled_sample_load_cannot_mutate_recreated_instance() {
    let state = CrumbsState::default();
    let app = AppState::default();
    let id = "stale-load";
    let directory = filesystem::ipc_temp_dir().unwrap();
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join(format!(
        "crumbs-stale-load-{}-{}.wav",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 48_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(&path, spec).unwrap();
    for sample in 0_i16..64 {
        writer.write_sample(sample).unwrap();
    }
    writer.finalize().unwrap();

    crate::block_on_test(create_crumbs(id.into(), &state, &app)).unwrap();
    let incarnation = state.instances.lock().unwrap()[id]
        .recording()
        .incarnation
        .to_string();
    let loaded = crate::block_on_test(load_sample(
        id.into(),
        path.to_string_lossy().into_owned(),
        incarnation.clone(),
        &state,
    ))
    .expect("the current instance must load the fixture");
    {
        let instances = state.instances.lock().unwrap();
        let original = &instances[id];
        assert!(original.samples.contains_key(&loaded.sample_id));
        let CrumbsEngineSlot::Dormant(parked) = &original.engine_slot else {
            panic!("original should be dormant");
        };
        assert_eq!(parked.active_sample, Some(loaded.sample_id));
    }
    let pending = load_sample(
        id.into(),
        path.to_string_lossy().into_owned(),
        incarnation,
        &state,
    );
    crate::block_on_test(destroy_crumbs(id.into(), &state, &app)).unwrap();
    crate::block_on_test(create_crumbs(id.into(), &state, &app)).unwrap();
    let result = crate::block_on_test(pending);
    std::fs::remove_file(&path).unwrap();

    let instances = state.instances.lock().unwrap();
    let replacement = &instances[id];
    assert!(
        result.is_err() && replacement.samples.is_empty(),
        "stale load result: {result:?}; replacement sample count: {}",
        replacement.samples.len()
    );
    assert!(replacement.samples.is_empty());
    let CrumbsEngineSlot::Dormant(parked) = &replacement.engine_slot else {
        panic!("replacement should be dormant");
    };
    assert!(parked.active_sample.is_none());
}

#[test]
fn replacement_during_sample_decode_cannot_mutate_successor() {
    let state = CrumbsState::default();
    let app = AppState::default();
    let id = "decode-race";
    let directory = filesystem::ipc_temp_dir().unwrap();
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join(format!(
        "crumbs-decode-race-{}-{}.wav",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 48_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(&path, spec).unwrap();
    for sample in 0_i16..64 {
        writer.write_sample(sample).unwrap();
    }
    writer.finalize().unwrap();
    crate::block_on_test(create_crumbs(id.into(), &state, &app)).unwrap();
    let incarnation = state.instances.lock().unwrap()[id]
        .recording()
        .incarnation
        .to_string();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let file = path.to_string_lossy().into_owned();
    std::thread::scope(|scope| {
        let shared_state = &state;
        let task = scope.spawn(move || {
            load_sample_with_decoder(id.into(), file, incarnation, shared_state, |path| {
                entered_tx.send(()).unwrap();
                resume_rx.recv().unwrap();
                daw_io::decode_audio_file(path)
            })
        });
        entered_rx.recv().unwrap();
        crate::block_on_test(destroy_crumbs(id.into(), &state, &app)).unwrap();
        crate::block_on_test(create_crumbs(id.into(), &state, &app)).unwrap();
        resume_tx.send(()).unwrap();
        assert!(task.join().unwrap().is_err());
    });
    {
        let instances = state.instances.lock().unwrap();
        let replacement = &instances[id];
        assert!(replacement.samples.is_empty());
        let CrumbsEngineSlot::Dormant(parked) = &replacement.engine_slot else {
            panic!("replacement should be dormant");
        };
        assert!(parked.active_sample.is_none());
    }
    let current = state.instances.lock().unwrap()[id]
        .recording()
        .incarnation
        .to_string();
    let loaded = crate::block_on_test(load_sample(
        id.into(),
        path.to_string_lossy().into_owned(),
        current,
        &state,
    ))
    .unwrap();
    std::fs::remove_file(path).unwrap();
    let instances = state.instances.lock().unwrap();
    let replacement = &instances[id];
    assert!(replacement.samples.contains_key(&loaded.sample_id));
    let CrumbsEngineSlot::Dormant(parked) = &replacement.engine_slot else {
        panic!("replacement should be dormant");
    };
    assert_eq!(parked.active_sample, Some(loaded.sample_id));
}

#[test]
fn sample_load_result_serializes_decode_warnings_for_the_typescript_boundary() {
    let result = SampleLoadResult {
        sample_id: 1,
        sample_rate: 48_000,
        channels: 2,
        frame_count: 128,
        duration_secs: 128.0 / 48_000.0,
        detected_root: None,
        detected_bpm: None,
        category: "percussive".to_string(),
        decode_warning_count: 2,
        decode_warnings: vec!["corrupt frame".to_string(), "truncated frame".to_string()],
    };

    let json = serde_json::to_value(result).expect("serialize SampleLoadResult");

    assert_eq!(json["decodeWarningCount"], 2);
    assert_eq!(
        json["decodeWarnings"],
        serde_json::json!(["corrupt frame", "truncated frame"])
    );
    assert_eq!(json["sampleRate"], 48_000);
    assert!(json.get("decode_warning_count").is_none());
}
