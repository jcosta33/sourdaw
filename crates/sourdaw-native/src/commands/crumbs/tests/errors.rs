//! Refusal text and lock-poisoning reporting: the strings the TypeScript
//! boundary and the panel match.

use super::support::*;
use super::*;

#[test]
fn already_exists_refusal_carries_the_text_typescript_matches() {
    assert_eq!(
        CrumbsRefusal::AlreadyExists {
            instance_id: "d-crumbs".into()
        }
        .to_string(),
        "Crumbs instance 'd-crumbs' already exists"
    );
}

/// The session-limit predicate itself, at the ceiling, in the wording
/// that names it: a stray create (a double init, a retry racing a slow
/// destroy) must refuse where the panel can report it, not as a
/// capture-slot refusal on the callback that leaves recording armed and
/// capturing silence with nothing saying why. The predicate is only half
/// the guarantee; the create path's call is pinned by
/// `create_crumbs_refuses_at_the_capture_ceiling_before_touching_the_engine`.
#[test]
fn the_crumbs_capture_ceiling_predicate_refuses_with_the_limit_named() {
    let state = CrumbsState::default();
    {
        let instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        assert!(ensure_crumbs_capture_headroom(&instances).is_ok());
    }

    {
        let mut instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        for index in 0..CRUMBS_CAPTURE_RESERVE {
            let (instance, _commit_tx, _recycle_rx, _cmd_rx) = instance_with_rings();
            instances.insert(format!("instance-{index}"), instance);
        }
    }

    let refusal = {
        let instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        ensure_crumbs_capture_headroom(&instances)
            .expect_err("a session at the capture ceiling must refuse another instance")
    };
    assert_eq!(refusal, CrumbsRefusal::CaptureHeadroomExhausted);
    assert_eq!(
        refusal.to_string(),
        format!("the session holds its maximum of {CRUMBS_CAPTURE_RESERVE} live crumbs instances")
    );

    // Destroying is what makes room: one below the ceiling admits again.
    state
        .instances
        .lock()
        .expect("crumbs state lock should be available")
        .remove("instance-0");
    {
        let instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        assert!(ensure_crumbs_capture_headroom(&instances).is_ok());
    }
}

/// A lock this cannot take is reported. Swallowing it as an empty refusal
/// list would read to the caller as "every dormant instance attached",
/// which is the one thing it does not know.
#[test]
fn a_poisoned_lock_is_reported_not_swallowed() {
    let state = Arc::new(CrumbsState::default());
    let app_state = AppState::default();

    let poisoner = Arc::clone(&state);
    let poisoned = std::thread::spawn(move || {
        let _guard = poisoner
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        panic!("poison the instances lock");
    })
    .join();
    assert!(poisoned.is_err(), "the poisoning thread must have panicked");

    let error = attach_dormant_crumbs(&state, &mut GraphRegistry::default(), &app_state.engine)
        .expect_err("a lock the attach cannot take is an error, not an empty result");
    assert!(
        matches!(
            error,
            CrumbsRefusal::LockPoisoned {
                lock: "crumbs state",
                ..
            }
        ),
        "the refusal must name the lock it could not take: {error:?}"
    );
    assert!(
        error.to_string().starts_with("Failed to lock crumbs state"),
        "the message must be the one every sibling uses: {error}"
    );
}
