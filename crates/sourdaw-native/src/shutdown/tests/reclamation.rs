use super::support::{engine_runtime, insert_live_engine_plugin, retirement_vec_holds};
use super::*;

/// The retirement vec's reclamation point has to stay terminal. A runtime
/// the scheduler releases *during* the teardown pass — an unload moments
/// before the quit — is past the cascade's own sweep, so the pass has to
/// sweep as it waits or that plugin's `destroy` never runs.
///
/// Sweeping *as* it waits, specifically: a pass that slept its whole budget
/// and swept once at the end would reclaim this runtime too. The requested
/// polls and the release after the first one distinguish those paths without
/// timing the other synchronous work in the cascade.
#[test]
fn a_runtime_released_during_the_pass_is_still_reclaimed() {
    let state = Arc::new(AppState::default());
    let processing = insert_live_engine_plugin(&state, "engine-instance");
    let mut scheduler_reference = Some(engine_runtime(&state, "engine-instance"));
    let mut requested_polls = Vec::new();

    let report = shutdown_with_wait(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
        |requested| {
            requested_polls.push(requested);
            assert!(
                retirement_vec_holds(
                    &state,
                    scheduler_reference
                        .as_ref()
                        .expect("the scheduler must still hold the runtime"),
                ),
                "the first sweep must leave a still-held runtime retired"
            );
            assert_eq!(
                processing.off_audio_thread_stops(),
                0,
                "the runtime must not be destroyed before the scheduler releases it"
            );
            drop(scheduler_reference.take());
            Duration::from_nanos(252_790_917)
        },
    );

    assert_eq!(requested_polls, [SCHEDULER_RELEASE_POLL]);
    assert_eq!(
        processing.off_audio_thread_stops(),
        1,
        "the release must be picked up by a later sweep and the teardown run here"
    );
    assert_eq!(report.destroyed_instances, 1);
    assert!(report.abandoned_instances.is_empty());
    assert_eq!(report.unreclaimed_retirements, 0);
}

#[test]
fn a_still_held_runtime_spends_the_measured_waiting_budget() {
    let state = AppState::default();
    let processing = insert_live_engine_plugin(&state, "engine-instance");
    let scheduler_reference = engine_runtime(&state, "engine-instance");
    let mut requested_polls = Vec::new();

    let report = shutdown_with_wait(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
        |requested| {
            requested_polls.push(requested);
            Duration::from_millis(502)
        },
    );

    assert_eq!(requested_polls, [SCHEDULER_RELEASE_POLL]);
    assert_eq!(processing.off_audio_thread_stops(), 0);
    assert_eq!(report.destroyed_instances, 0);
    assert_eq!(report.abandoned_instances, ["Live Fixture"]);
    assert_eq!(report.unreclaimed_retirements, 1);
    assert_eq!(Arc::strong_count(&scheduler_reference), 2);
    assert!(retirement_vec_holds(&state, &scheduler_reference));
}
