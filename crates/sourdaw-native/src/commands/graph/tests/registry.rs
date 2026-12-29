mod lifecycle;

mod readback;

mod reports;

use crate::commands::graph::registry::*;


#[test]
fn audition_incarnation_keeps_its_namespace_until_engine_retirement() {
    let mut registry = GraphRegistry::default();
    let initial = registry
        .engine_incarnation()
        .expect("epoch zero is witnessed");
    assert!(initial.ends_with(":0"));
    assert_eq!(
        registry.clone().engine_incarnation().as_deref(),
        Some(initial.as_str())
    );
    assert_ne!(
        GraphRegistry::default().engine_incarnation().as_deref(),
        Some(initial.as_str())
    );
    registry.reset_for_engine_restart();
    let replacement = registry.engine_incarnation().expect("restart is witnessed");
    assert_ne!(replacement, initial);
    assert_eq!(replacement.split(':').next(), initial.split(':').next());
    assert!(replacement.ends_with(":1"));
    registry.engine_epoch = u64::MAX;
    assert_eq!(registry.engine_incarnation(), None);
}
