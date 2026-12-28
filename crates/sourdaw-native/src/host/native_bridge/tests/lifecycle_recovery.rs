//! Lifecycle gates, unload, unresponsive recovery and refusal text.

use super::support::*;
use super::*;

#[test]
fn vst3_lifecycle_validity_withholds_overlapping_turns_and_never_revives_old_cuts() {
    use crate::host::hosted_reload::{Vst3ValidityFence, Vst3WriteFence};

    let fence = Arc::new(Vst3WriteFence::default());
    let wrapper = ClapWrapper::new_engine_owned_command_fixture(
        "inert lifecycle scaffold",
        Vec::new(),
        false,
    );
    let mut shared = SharedHostedPlugin::new(wrapper);
    shared.vst3_write_fence = Some(Arc::clone(&fence));
    let original = fence.lifecycle.quiescent_cut().unwrap();
    let held = fence.lifecycle.enter().unwrap();
    assert_eq!(fence.lifecycle.quiescent_cut(), None);
    shared.begin_unload();
    assert_eq!(fence.lifecycle.quiescent_cut(), None);
    shared.cancel_unload();
    assert_eq!(fence.lifecycle.quiescent_cut(), None);
    drop(held);
    let after_unload = fence.lifecycle.quiescent_cut().unwrap();
    assert!(after_unload > original);
    assert!(shared.ensure_public_control_allowed().is_ok());

    shared.mark_unresponsive();
    let after_refusal = fence.lifecycle.quiescent_cut().unwrap();
    assert!(after_refusal > after_unload);
    shared.recover_if_unresponsive();
    assert_eq!(fence.lifecycle.quiescent_cut(), Some(after_refusal));
    assert_ne!(fence.lifecycle.quiescent_cut(), Some(original));
    let _ticket = shared.begin_state_restore();
    assert!(fence
        .lifecycle
        .quiescent_cut()
        .is_some_and(|cut| cut > after_refusal));
    let before_retire = fence.lifecycle.quiescent_cut().unwrap();
    shared.retire();
    assert!(fence
        .lifecycle
        .quiescent_cut()
        .is_some_and(|cut| cut > before_retire));

    let terminal = Vst3ValidityFence::terminal_fixture();
    assert_eq!(terminal.quiescent_cut(), None);
    assert!(terminal.enter().is_none());
    assert_eq!(terminal.quiescent_cut(), None);
}

#[test]
fn beginning_an_unload_asks_the_audio_thread_to_stop_processing() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared = SharedHostedPlugin::new(wrapper);
    let gate = shared.processing_gate();
    gate.request_start();

    shared.begin_unload();

    assert!(
        !gate.wants_processing(),
        "an unload must withdraw the intent to process before deactivate runs"
    );
}

#[test]
fn an_unloading_instance_is_visited_for_the_stop_but_never_processed() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared = SharedHostedPlugin::new(wrapper);
    shared.processing_gate().request_start();

    assert!(
        shared.with_process(|_, _| ()).is_some(),
        "an active instance processes normally"
    );

    shared.begin_unload();

    assert!(
        shared.with_process(|_, _| ()).is_none(),
        "an unloading instance is never handed a block to process"
    );
    assert!(
        shared.processing_gate().has_stopped(),
        "the audio-thread visit still leaves the CLAP processing state"
    );
}

/// The defect this guards: the gate wait fell back to an unbounded `lock()`,
/// so one vendor call that never returned held every later control call on
/// the instance — unload included — forever.
#[test]
fn a_control_call_behind_a_hung_holder_gives_up_and_the_instance_fails_fast_after() {
    let gate_deadline = Duration::from_millis(100);
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared =
        Arc::new(SharedHostedPlugin::new(wrapper).with_control_gate_deadline(gate_deadline));
    assert!(
        shared.with_process(|_, _| ()).is_some(),
        "the fixture must process while it is responsive"
    );
    let (release, holder) = hold_control_gate_until_released(&shared);

    let unloading = Arc::clone(&shared);
    let unload = answer_within(Duration::from_secs(5), move || {
        unloading
            .with_unload_control(Duration::from_secs(2), |_| Ok(()))
            .map_err(PluginControlError::into_refusal)
    });
    let Some((unload_outcome, unload_waited)) = unload else {
        let _ = release.send(());
        panic!("an unload behind a hung control call never answered");
    };

    let controlling = Arc::clone(&shared);
    let later = answer_within(Duration::from_secs(5), move || {
        (
            controlling
                .with_control(Duration::from_secs(2), |_| Ok(()))
                .map_err(PluginControlError::into_refusal),
            controlling
                .try_with_control(Duration::from_secs(2), |_| Ok(()))
                .map_err(PluginControlError::into_refusal),
        )
    });
    let still_hung_processable = shared.lifecycle.allows_process();
    let still_hung_asked_to_process = shared.processing_gate().wants_processing();
    let _ = release.send(());
    let Some(((later_control, later_try_control), later_waited)) = later else {
        panic!("a control call on an instance already found unresponsive never answered");
    };

    let unload_error = unload_outcome.expect_err("the unload must give up behind a hung holder");
    assert_eq!(
        unload_error,
        PluginControlRefusal::Unresponsive {
            plugin: "fixture".to_string()
        },
        "the unload must answer the unresponsive refusal naming the plugin"
    );
    let unload_text = unload_error.to_string();
    assert!(
        unload_text.starts_with("plugin-unresponsive:") && unload_text.contains("'fixture'"),
        "the unresponsive refusal must carry the wire marker and name the plugin, answered {unload_text:?}"
    );
    assert!(
        unload_waited >= gate_deadline,
        "the unload must wait out the gate deadline before giving up, gave up after {unload_waited:?}"
    );
    assert_eq!(later_control, Err(unload_error.clone()));
    assert_eq!(later_try_control, Err(unload_error));
    assert!(
        later_waited < gate_deadline,
        "an instance already found unresponsive must refuse without waiting again, waited {later_waited:?}"
    );
    assert_eq!(
        holder.join().expect("the holding thread must not panic"),
        Ok(()),
        "the hung call itself is left to finish whenever it does"
    );
    assert!(
        !still_hung_processable && !still_hung_asked_to_process,
        "an instance whose call is still hung must be neither processable nor asked to process"
    );
}

/// A call that outlived the gate deadline but did return was slow, not
/// hung: once it lets go, the next control call runs, and the instance
/// processes again.
#[test]
fn an_instance_found_unresponsive_recovers_once_its_slow_call_returns() {
    let gate_deadline = Duration::from_millis(100);
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared =
        Arc::new(SharedHostedPlugin::new(wrapper).with_control_gate_deadline(gate_deadline));
    let (release, holder) = hold_control_gate_until_released(&shared);

    let waiting = Arc::clone(&shared);
    let gave_up = answer_within(Duration::from_secs(5), move || {
        waiting
            .with_unload_control(Duration::from_secs(2), |_| Ok(()))
            .map_err(PluginControlError::into_refusal)
    });
    let Some((gave_up, _)) = gave_up else {
        let _ = release.send(());
        panic!("a waiter behind a slow control call never answered");
    };
    assert_eq!(
        gave_up,
        Err(PluginControlRefusal::Unresponsive {
            plugin: "fixture".to_string()
        }),
        "the waiter must give up at the deadline while the slow call holds the gate"
    );
    assert!(shared.lifecycle.is_unresponsive());
    let _ = release.send(());
    assert_eq!(
        holder.join().expect("the holding thread must not panic"),
        Ok(())
    );

    let recovering = Arc::clone(&shared);
    let recovered = answer_within(Duration::from_secs(5), move || {
        recovering
            .with_control(Duration::from_secs(2), |_| Ok(()))
            .map_err(PluginControlError::into_refusal)
    });
    let Some((recovered, _)) = recovered else {
        panic!("a control call on a free gate never answered");
    };

    assert_eq!(
        recovered,
        Ok(()),
        "the first control call to find the gate free must run"
    );
    assert!(
        !shared.lifecycle.is_unresponsive(),
        "taking the free gate must withdraw the unresponsive verdict"
    );
    assert!(
        shared.processing_gate().wants_processing(),
        "a recovered active instance must be asked to process again"
    );
    assert!(
        shared.with_process(|_, _| ()).is_some(),
        "a recovered instance must be processed again"
    );
}

/// A plugin found unresponsive that nobody calls again — no editor open, no
/// parameter write, no unload — must not stay silent once its slow call
/// returns: letting go of the gate is itself the proof it answers again.
#[test]
fn an_instance_found_unresponsive_processes_again_when_its_slow_call_lets_go() {
    let gate_deadline = Duration::from_millis(100);
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    let shared =
        Arc::new(SharedHostedPlugin::new(wrapper).with_control_gate_deadline(gate_deadline));
    let (release, holder) = hold_control_gate_until_released(&shared);

    let waiting = Arc::clone(&shared);
    let gave_up = answer_within(Duration::from_secs(5), move || {
        waiting
            .with_control(Duration::from_secs(2), |_| Ok(()))
            .map_err(PluginControlError::into_refusal)
    });
    let Some((gave_up, _)) = gave_up else {
        let _ = release.send(());
        panic!("a waiter behind a slow control call never answered");
    };
    assert_eq!(
        gave_up,
        Err(PluginControlRefusal::Unresponsive {
            plugin: "fixture".to_string()
        }),
        "the waiter must give up at the deadline while the slow call holds the gate"
    );
    assert!(shared.lifecycle.is_unresponsive());

    let _ = release.send(());
    assert_eq!(
        holder.join().expect("the holding thread must not panic"),
        Ok(())
    );

    assert!(
        !shared.lifecycle.is_unresponsive(),
        "the slow call letting go of the gate must withdraw the verdict"
    );
    assert!(
        shared.processing_gate().wants_processing(),
        "a recovered active instance must be asked to process again"
    );
    assert!(
        shared.with_process(|_, _| ()).is_some(),
        "a recovered instance must be processed with no further control call"
    );
}

/// When the other side of a race with a recovery runs: before the
/// recovery, at one of its steps, or after it.
#[derive(Clone, Copy, Debug)]
enum RacePoint {
    Before,
    At(RecoveryStep),
    After,
}

/// Run the real recovery with `other_side` at `point`, and fail if the
/// point was never reached.
fn recover_with_other_side_at(
    shared: &SharedHostedPlugin<ClapWrapper>,
    point: RacePoint,
    other_side: fn(&SharedHostedPlugin<ClapWrapper>),
) {
    match point {
        RacePoint::Before => {
            other_side(shared);
            shared.recover_if_unresponsive();
        }
        RacePoint::At(step) => {
            shared.interleave_with_recovery(step, other_side);
            shared.recover_if_unresponsive();
            assert!(
                !shared.recovery_interleaving_pending(),
                "the recovery never reached {step:?}"
            );
        }
        RacePoint::After => {
            shared.recover_if_unresponsive();
            other_side(shared);
        }
    }
}

/// A recovery and a cancelled unload can race on an instance that is both
/// unresponsive and unloading. Whether the unload is cancelled before the
/// recovery, between its withdrawing the verdict and its restart, or after
/// it, the instance must end up asked to process and processable.
#[test]
fn a_recovery_racing_a_cancelled_unload_never_loses_the_restart() {
    let points = [
        RacePoint::Before,
        RacePoint::At(RecoveryStep::VerdictWithdrawn),
        RacePoint::After,
    ];
    for point in points {
        let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
        let shared = SharedHostedPlugin::new(wrapper);
        shared.begin_unload();
        shared.mark_unresponsive();
        recover_with_other_side_at(&shared, point, |shared| shared.cancel_unload());
        assert!(
            shared.processing_gate().wants_processing() && shared.lifecycle.allows_process(),
            "the restart was lost with the unload cancelled at {point:?}"
        );
    }
}

/// A recovery and an unload can race on an active, unresponsive instance.
/// Wherever the unload lands relative to the recovery, the unloading
/// instance must end up not asked to process.
#[test]
fn a_recovery_racing_an_unload_never_leaves_the_unloading_instance_asked_to_process() {
    let points = [
        RacePoint::Before,
        RacePoint::At(RecoveryStep::VerdictWithdrawn),
        RacePoint::At(RecoveryStep::LifecycleReadActive),
        RacePoint::At(RecoveryStep::StartRequested),
        RacePoint::After,
    ];
    for point in points {
        let wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
        let shared = SharedHostedPlugin::new(wrapper);
        shared.mark_unresponsive();
        recover_with_other_side_at(&shared, point, |shared| shared.begin_unload());
        assert!(
            !shared.lifecycle.is_active(),
            "the unload at {point:?} must leave the instance unloading"
        );
        assert!(
            !shared.processing_gate().wants_processing(),
            "the unloading instance was left asked to process with the unload at {point:?}"
        );
    }
}

#[test]
fn plugin_lifecycle_rejects_public_control_after_unload_begins() {
    let lifecycle = PluginRuntimeLifecycle::new();

    assert!(lifecycle.ensure_public_control_allowed("fixture").is_ok());

    lifecycle.begin_unload();

    assert_eq!(
        lifecycle.ensure_public_control_allowed("fixture"),
        Err(PluginControlRefusal::Unloading {
            plugin: "fixture".to_string()
        })
    );
    assert_eq!(
        lifecycle
            .ensure_public_control_allowed("fixture")
            .unwrap_err()
            .to_string(),
        "Engine-owned plugin instance 'fixture' is unloading"
    );
    assert!(!lifecycle.allows_process());
}

#[test]
fn control_refusals_keep_their_historical_text() {
    let plugin = || "fixture".to_string();
    let cases = [
        (
            PluginControlRefusal::Retired { plugin: plugin() },
            "Engine-owned plugin instance 'fixture' has been retired",
        ),
        (
            PluginControlRefusal::InvalidLifecycle {
                plugin: plugin(),
                state: 7,
            },
            "Engine-owned plugin instance 'fixture' is in invalid lifecycle state 7",
        ),
        (
            PluginControlRefusal::GateBusy { plugin: plugin() },
            "Plugin non-RT control path for 'fixture' is busy",
        ),
        (
            PluginControlRefusal::Unresponsive { plugin: plugin() },
            "plugin-unresponsive: Plugin 'fixture' stopped responding inside a call and is no longer processed or controlled",
        ),
    ];
    for (refusal, text) in cases {
        assert_eq!(refusal.to_string(), text);
    }
    assert_eq!(
        ParameterWriteError::NotActivated { plugin: plugin() }.to_string(),
        "CLAP plugin 'fixture' is not activated; parameter update rejected"
    );
    assert_eq!(
        ParameterWriteError::NonFinite {
            plugin: plugin(),
            value: f64::NAN
        }
        .to_string(),
        "Invalid parameter value for plugin 'fixture': NaN"
    );
    assert_eq!(
        ParameterWriteError::QueueFull { plugin: plugin() }.to_string(),
        "Pending parameter queue full for plugin 'fixture'"
    );
    assert_eq!(
        PluginStateError::PendingWrites { plugin: plugin() }.to_string(),
        "Plugin 'fixture' has pending parameter writes awaiting audio processing; retry state save after the process path drains them"
    );
    assert_eq!(
        PadAuditionError::IdsExhausted.to_string(),
        "Crumbs pad audition ids exhausted"
    );
    assert_eq!(
        PadAuditionError::QueueFull(CrumbsCommandQueueFull).to_string(),
        "Command queue full"
    );
}

#[test]
fn cancelled_unload_restores_public_control_and_processing_eligibility() {
    let lifecycle = PluginRuntimeLifecycle::new();
    lifecycle.begin_unload();

    lifecycle.cancel_unload();

    assert!(lifecycle.ensure_public_control_allowed("fixture").is_ok());
    assert!(lifecycle.allows_process());
}
