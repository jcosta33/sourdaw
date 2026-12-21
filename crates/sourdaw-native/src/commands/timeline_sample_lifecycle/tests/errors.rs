use super::super::errors::TimelineMaterialError;
use crate::commands::graph_refusals::EngineNotRendering;

#[test]
fn timeline_material_errors_keep_the_text_their_strings_carried() {
    assert_eq!(
        TimelineMaterialError::EngineNotRendering(EngineNotRendering::TimelineRetirement)
            .to_string(),
        "engine-not-rendering: timeline retirement requires engine recovery"
    );
    let poisoned = std::sync::Mutex::new(());
    let _ = std::panic::catch_unwind(|| {
        let _guard = poisoned.lock().unwrap();
        panic!("poison the lock");
    });
    let refusal = TimelineMaterialError::from(poisoned.lock().unwrap_err());
    assert!(matches!(refusal, TimelineMaterialError::StatePoisoned));
    assert_eq!(
        refusal.to_string(),
        poisoned.lock().unwrap_err().to_string()
    );
    assert_eq!(
        TimelineMaterialError::UnknownSample {
            source: "kick".to_string()
        }
        .to_string(),
        "schedule-clip: unknown sample 'kick' — register it with register_timeline_sample first"
    );
}
