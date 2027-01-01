use super::super::model::WHISPER_MODEL_FILE;
use super::super::state::asr_status_from_loaded_name;

#[test]
fn local_voice_loader_uses_only_the_verified_cached_model_reader() {
    let production_source = super::support::SPEECH_SOURCE;

    assert!(production_source.contains("verified_cached_model::read_verified_cached_model"));
    assert!(!production_source.contains("model_download"));
    assert!(!production_source.contains("ensure_model"));
    assert!(!production_source.contains("reqwest::"));
}

#[test]
fn asr_status_reports_the_actual_loaded_model_name_not_a_hardcoded_default() {
    let status = asr_status_from_loaded_name(Some("my-custom-model.bin"));
    assert!(status.loaded);
    assert_eq!(status.model_name, Some("my-custom-model.bin".to_string()));

    // A custom local model remains the status source when it was loaded
    // before the cached Whisper artifact.
    let custom = asr_status_from_loaded_name(Some(WHISPER_MODEL_FILE));
    assert_eq!(custom.model_name, Some(WHISPER_MODEL_FILE.to_string()));
    let other = asr_status_from_loaded_name(Some("fine-tuned-en.bin"));
    assert_eq!(other.model_name, Some("fine-tuned-en.bin".to_string()));
}

#[test]
fn asr_status_reports_unloaded_with_no_model_name() {
    let status = asr_status_from_loaded_name(None);
    assert!(!status.loaded);
    assert_eq!(status.model_name, None);
}
