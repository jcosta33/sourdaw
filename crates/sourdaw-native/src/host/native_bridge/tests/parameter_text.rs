//! Parameter display text: carry/merge of cached text and the bounded text pass.

use super::support::*;
use super::*;

fn text_fixture_parameter(id: u32, value: f64, text: Option<&str>) -> PluginParameter {
    PluginParameter {
        id,
        name: format!("Param {id}"),
        value,
        default_value: 0.0,
        min_value: 0.0,
        max_value: 1.0,
        unit: None,
        is_automatable: true,
        display_text: text.map(str::to_string),
        step_count: 0,
        is_list: false,
        is_read_only: false,
    }
}

#[test]
fn merged_text_lands_only_on_the_entry_whose_value_is_unchanged() {
    let mut cached = vec![
        text_fixture_parameter(1, 0.25, None),
        text_fixture_parameter(2, 0.9, None),
        text_fixture_parameter(3, 0.5, Some("kept")),
        text_fixture_parameter(4, -0.0, None),
        text_fixture_parameter(6, 0.7, None),
    ];
    let texted = vec![
        text_fixture_parameter(1, 0.25, Some("quarter")),
        text_fixture_parameter(2, 0.3, Some("stale")),
        text_fixture_parameter(3, 0.5, None),
        text_fixture_parameter(4, 0.0, Some("sign differs")),
        text_fixture_parameter(5, 0.7, Some("id not cached")),
    ];

    merge_parameter_text(&mut cached, &texted);

    let texts: Vec<Option<&str>> = cached
        .iter()
        .map(|parameter| parameter.display_text.as_deref())
        .collect();
    assert_eq!(texts, vec![Some("quarter"), None, Some("kept"), None, None]);
}

/// The command fixture stands in for a plugin whose enumeration is
/// text-less, so every test that reads its list sees a text only from the
/// text pass, as it would from a real plugin.
#[test]
fn a_fixture_enumeration_carries_no_text_though_the_fixture_holds_some() {
    let mut wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    wrapper.set_engine_owned_command_fixture_parameters(vec![text_fixture_parameter(
        7,
        0.5,
        Some("held text"),
    )]);

    let parameters = wrapper.get_parameters();

    assert_eq!(parameters.len(), 1);
    assert_eq!(parameters[0].display_text, None);
    assert_eq!(
        wrapper.parameter_value_text(7, 0.5).as_deref(),
        Some("held text"),
        "the text stays reachable through the per-parameter read"
    );
}

#[test]
fn unchanged_text_is_carried_only_to_the_entry_with_the_same_id_and_value_bits() {
    let cached = vec![
        text_fixture_parameter(1, 0.25, Some("quarter")),
        text_fixture_parameter(2, 0.9, Some("stale")),
        text_fixture_parameter(3, -0.0, Some("negative zero")),
        text_fixture_parameter(4, 0.7, Some("other id")),
    ];
    let snapshot = vec![
        text_fixture_parameter(1, 0.25, None),
        text_fixture_parameter(2, 0.3, None),
        text_fixture_parameter(3, 0.0, None),
        text_fixture_parameter(5, 0.7, None),
    ];

    let carried = with_unchanged_text_carried(&cached, &snapshot);

    let texts: Vec<Option<&str>> = carried
        .iter()
        .map(|parameter| parameter.display_text.as_deref())
        .collect();
    assert_eq!(texts, vec![Some("quarter"), None, None, None]);
    assert_eq!(
        carried
            .iter()
            .map(|parameter| parameter.value)
            .collect::<Vec<_>>(),
        vec![0.25, 0.3, 0.0, 0.7],
        "the snapshot's values are what is cached"
    );
}

/// A text pass is reached from async command bodies, and while a waiter is
/// queued, or the gate is busy, it waits up to its whole budget. That wait must release
/// its worker like every other blocking wait on the control path, or
/// unrelated commands queued on the worker stall behind it.
#[test]
fn a_text_pass_waiting_for_the_gate_does_not_park_unrelated_work_on_the_runtime() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .expect("multi-threaded test runtime");

    runtime.block_on(async {
        let (shared, mut parameters) = instance_with_observed_text(1, || {});
        let (release, holder) = hold_control_gate_until_released(&shared);

        let waiting = Arc::clone(&shared);
        let waiter = thread::spawn(move || {
            waiting
                .with_control(Duration::from_secs(2), |_| {
                    Ok::<_, std::convert::Infallible>(())
                })
                .map_err(PluginControlError::into_refusal)
        });
        let queued_deadline = Instant::now() + Duration::from_secs(5);
        while shared.control_gate_waiters.load(Ordering::Acquire) == 0 {
            assert!(
                Instant::now() < queued_deadline,
                "the waiter never queued on the gate"
            );
            thread::sleep(Duration::from_millis(1));
        }

        let (pass_started, pass_has_started) = std::sync::mpsc::channel();
        let filling = Arc::clone(&shared);
        let pass = tokio::spawn(async move {
            let _ = pass_started.send(());
            filling.fill_parameter_text(&mut parameters, Duration::from_secs(30));
        });
        pass_has_started
            .recv_timeout(Duration::from_secs(5))
            .expect("the text pass never started on the runtime's only worker");

        let (unrelated_done, unrelated_answered) = std::sync::mpsc::channel();
        tokio::spawn(async move {
            let _ = unrelated_done.send(());
        });
        // Waited on this thread, not the runtime's timer: a parked worker
        // is the one that would drive it.
        let unrelated_ran = unrelated_answered
            .recv_timeout(Duration::from_secs(5))
            .is_ok();
        let pass_finished_first = pass.is_finished();

        let _ = release.send(());
        holder
            .join()
            .expect("the holder must not panic")
            .expect("the holder is admitted");
        waiter
            .join()
            .expect("the waiter must not panic")
            .expect("the waiter is admitted");
        let _ = pass.await;

        assert!(
            unrelated_ran,
            "unrelated runtime work never ran while a text pass waited for the gate: the pass parked the runtime's only worker"
        );
        assert!(
            !pass_finished_first,
            "the text pass finished before the unrelated work, so it never stood aside"
        );
    });
}

/// The defect this guards: text was read inside the enumeration, so a writer
/// queued on the gate waited for every parameter's text callback in turn.
/// Filling text one visit per parameter lets that writer in between two.
#[test]
fn a_writer_waiting_during_a_text_pass_gets_the_gate_between_two_parameters() {
    const PARAMETERS: usize = 10;
    let reads = Arc::new(AtomicUsize::new(0));
    let (read_started, first_read_started) = std::sync::mpsc::channel::<()>();
    let (let_first_read_finish, first_read_may_finish) = std::sync::mpsc::channel::<()>();
    let read_started = Mutex::new(read_started);
    let first_read_may_finish = Mutex::new(first_read_may_finish);
    let counting = Arc::clone(&reads);
    let reads_with_a_waiter = Arc::new(AtomicUsize::new(0));
    let observing = Arc::clone(&reads_with_a_waiter);
    let plugin_under_read = Arc::new(std::sync::OnceLock::<
        std::sync::Weak<SharedHostedPlugin<ClapWrapper>>,
    >::new());
    let reading = Arc::clone(&plugin_under_read);
    // The first read does not return until the writer is queued on the
    // gate, so the order below is made by the test, not by a clock.
    let (shared, mut parameters) = instance_with_observed_text(PARAMETERS as u32, move || {
        let owner = reading.get().and_then(std::sync::Weak::upgrade);
        if owner.is_some_and(|owner| owner.control_gate_waiters.load(Ordering::Acquire) > 0) {
            observing.fetch_add(1, Ordering::SeqCst);
        }
        if counting.fetch_add(1, Ordering::SeqCst) == 0 {
            let _ = read_started.lock().expect("sender lock").send(());
            let _ = first_read_may_finish.lock().expect("receiver lock").recv();
        }
    });
    plugin_under_read
        .set(Arc::downgrade(&shared))
        .expect("the plugin is registered once");
    let filling = Arc::clone(&shared);
    let fill = thread::spawn(move || {
        filling.fill_parameter_text(&mut parameters, Duration::from_secs(30));
        parameters
    });
    first_read_started
        .recv_timeout(Duration::from_secs(5))
        .expect("the text pass never started its first read");

    let writing = Arc::clone(&shared);
    let counted = Arc::clone(&reads);
    let (wrote, written) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let reads_when_it_got_the_gate = writing
            .with_control(Duration::from_secs(2), |_| {
                Ok::<_, std::convert::Infallible>(counted.load(Ordering::SeqCst))
            })
            .map_err(PluginControlError::into_refusal);
        let _ = wrote.send(reads_when_it_got_the_gate);
    });
    let queued_deadline = Instant::now() + Duration::from_secs(5);
    while shared.control_gate_waiters.load(Ordering::Acquire) == 0 {
        assert!(
            Instant::now() < queued_deadline,
            "the writer never queued on the gate"
        );
        thread::sleep(Duration::from_millis(1));
    }
    let _ = let_first_read_finish.send(());

    let reads_when_it_got_the_gate = written
        .recv_timeout(Duration::from_secs(5))
        .expect("a writer queued behind a text pass never got the gate")
        .expect("the writer is admitted");
    let parameters = fill.join().expect("the text pass must not panic");

    assert!(
        reads_when_it_got_the_gate < PARAMETERS,
        "the writer got the gate after {reads_when_it_got_the_gate} of {PARAMETERS} reads: it waited out the pass"
    );
    assert_eq!(
        reads_with_a_waiter.load(Ordering::SeqCst),
        0,
        "a text read started while a writer was registered as waiting"
    );
    let texts: Vec<Option<String>> = parameters
        .iter()
        .map(|parameter| parameter.display_text.clone())
        .collect();
    assert_eq!(
        texts,
        (0..PARAMETERS)
            .map(|id| Some(format!("text {id}")))
            .collect::<Vec<_>>(),
        "the pass resumes after the writer and every parameter carries its text"
    );
}

/// A busy gate is waited for, not given up on: the gate is held until the
/// pass has observably met it busy, and only then released.
#[test]
fn a_text_pass_behind_a_busy_gate_reads_every_parameter_once_the_gate_frees() {
    const PARAMETERS: usize = 4;
    let reads = Arc::new(AtomicUsize::new(0));
    let counting = Arc::clone(&reads);
    let (shared, mut parameters) = instance_with_observed_text(PARAMETERS as u32, move || {
        counting.fetch_add(1, Ordering::SeqCst);
    });
    let (release, holder) = hold_control_gate_until_released(&shared);

    let filling = Arc::clone(&shared);
    let (pass_done, pass_answered) = std::sync::mpsc::channel();
    thread::spawn(move || {
        filling.fill_parameter_text(&mut parameters, Duration::from_secs(30));
        let _ = pass_done.send(parameters);
    });
    // Release only once the pass has met the busy gate and paused on it, so
    // the wait for a busy gate is what the pass is observed to survive.
    let met_busy_gate_deadline = Instant::now() + Duration::from_secs(5);
    while shared.text_pass_busy_gate_pauses.load(Ordering::Acquire) == 0 {
        if Instant::now() >= met_busy_gate_deadline {
            let _ = release.send(());
            panic!("the text pass never met the busy gate");
        }
        thread::sleep(Duration::from_millis(1));
    }
    let _ = release.send(());
    holder
        .join()
        .expect("the holding thread must not panic")
        .expect("the hold must succeed");

    // The watchdog only stops a hang; the observation is the text below.
    let parameters = pass_answered
        .recv_timeout(Duration::from_secs(5))
        .expect("a text pass behind a busy gate never finished once it freed");
    let texts: Vec<Option<String>> = parameters
        .iter()
        .map(|parameter| parameter.display_text.clone())
        .collect();
    assert_eq!(
        texts,
        (0..PARAMETERS)
            .map(|id| Some(format!("text {id}")))
            .collect::<Vec<_>>(),
        "every parameter carries its text once the busy gate freed"
    );
    assert_eq!(
        reads.load(Ordering::SeqCst),
        PARAMETERS,
        "each parameter's text is read exactly once"
    );
}

/// A waiter's registration ends when it leaves the wait, not only when it
/// takes the gate. A registration that outlived a waiter which gave up would
/// hold the text pass aside for the rest of its budget.
#[test]
fn a_waiter_that_leaves_without_taking_the_gate_releases_the_text_pass() {
    const PARAMETERS: usize = 10;
    let (read_started, first_read_started) = std::sync::mpsc::channel::<()>();
    let (let_first_read_finish, first_read_may_finish) = std::sync::mpsc::channel::<()>();
    let read_started = Mutex::new(read_started);
    let first_read_may_finish = Mutex::new(first_read_may_finish);
    let reads = Arc::new(AtomicUsize::new(0));
    let counting = Arc::clone(&reads);
    // The text pass is itself the holder: its first read keeps the gate
    // until the waiter has come and gone.
    let (shared, mut parameters) = instance_with_observed_text(PARAMETERS as u32, move || {
        if counting.fetch_add(1, Ordering::SeqCst) == 0 {
            let _ = read_started.lock().expect("sender lock").send(());
            let _ = first_read_may_finish.lock().expect("receiver lock").recv();
        }
    });
    let filling = Arc::clone(&shared);
    let (pass_done, pass_answered) = std::sync::mpsc::channel();
    thread::spawn(move || {
        filling.fill_parameter_text(&mut parameters, Duration::from_secs(30));
        let _ = pass_done.send(parameters);
    });
    first_read_started
        .recv_timeout(Duration::from_secs(5))
        .expect("the text pass never started its first read");

    let abandoned = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let giving_up = Arc::clone(&abandoned);
    let waiting = Arc::clone(&shared);
    let (waiter_left, waiter_answered) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let outcome = waiting
            .lock_non_rt_control_unless(&|| giving_up.load(Ordering::SeqCst))
            .map(drop);
        let _ = waiter_left.send(outcome);
    });
    let queued_deadline = Instant::now() + Duration::from_secs(5);
    while shared.control_gate_waiters.load(Ordering::Acquire) == 0 {
        assert!(
            Instant::now() < queued_deadline,
            "the waiter never queued on the gate"
        );
        thread::sleep(Duration::from_millis(1));
    }
    abandoned.store(true, Ordering::SeqCst);
    let waiter_outcome = waiter_answered
        .recv_timeout(Duration::from_secs(5))
        .expect("the waiter never left the wait");
    assert!(
        matches!(waiter_outcome, Err(PluginControlRefusal::GateBusy { .. })),
        "the waiter left without the gate: {waiter_outcome:?}"
    );
    let _ = let_first_read_finish.send(());

    // The watchdog only stops a hang; the observation is the text below.
    let parameters = pass_answered
        .recv_timeout(Duration::from_secs(10))
        .expect("the text pass kept waiting on a waiter that had already left");
    assert!(
        parameters
            .iter()
            .all(|parameter| parameter.display_text.as_deref()
                == Some(format!("text {}", parameter.id)).as_deref()),
        "every parameter carries its text once the waiter has left"
    );
}

#[test]
fn a_text_pass_stops_starting_reads_once_its_budget_is_spent() {
    let budget = Duration::from_millis(300);
    let reads = Arc::new(AtomicUsize::new(0));
    let counting = Arc::clone(&reads);
    // The first read outlasts the whole budget, measured from a point after
    // the pass began: a slow host only makes it longer, never shorter.
    let (shared, mut parameters) = instance_with_observed_text(20, move || {
        if counting.fetch_add(1, Ordering::SeqCst) == 0 {
            let read_began = Instant::now();
            while read_began.elapsed() < budget {
                thread::sleep(Duration::from_millis(1));
            }
        }
    });

    shared.fill_parameter_text(&mut parameters, budget);

    assert_eq!(
        reads.load(Ordering::SeqCst),
        1,
        "no read may start once the budget is spent"
    );
    assert!(
        parameters.first().is_some_and(|p| p.display_text.is_some()),
        "a parameter inside the budget carries text"
    );
    assert!(
        parameters.last().is_some_and(|p| p.display_text.is_none()),
        "a parameter past the budget carries no text"
    );
}

#[test]
fn a_text_pass_starts_no_read_after_standing_aside_to_its_deadline() {
    let budget = Duration::from_millis(100);
    let read_starts = Arc::new(Mutex::new(Vec::<Instant>::new()));
    let recording = Arc::clone(&read_starts);
    let (shared, mut parameters) = instance_with_observed_text(2, move || {
        recording.lock().expect("read log").push(Instant::now());
    });
    // A waiter that never takes the gate for the whole pass.
    shared.control_gate_waiters.fetch_add(1, Ordering::AcqRel);

    let started = Instant::now();
    let filling = Arc::clone(&shared);
    let fill = answer_within(Duration::from_secs(5), move || {
        filling.fill_parameter_text(&mut parameters, budget);
        parameters
    });
    // Only after the watchdog answered: the watchdog is what catches a pass
    // that ignored its deadline; this releases the registration afterwards.
    shared.control_gate_waiters.fetch_sub(1, Ordering::AcqRel);
    let Some((parameters, _)) = fill else {
        panic!("a text pass behind a waiter that never took the gate outlived its deadline");
    };

    let reads_at_or_after_the_deadline = read_starts
        .lock()
        .expect("read log")
        .iter()
        .filter(|read_start| **read_start >= started + budget)
        .count();
    assert_eq!(
        reads_at_or_after_the_deadline, 0,
        "a read started once the pass had spent the whole budget waiting on a waiter"
    );
    assert!(
        parameters.iter().all(|p| p.display_text.is_none()),
        "no parameter carries text when the budget was spent waiting on a waiter"
    );
}

#[test]
fn a_text_pass_waits_for_a_busy_gate_no_longer_than_its_budget() {
    let reads = Arc::new(AtomicUsize::new(0));
    let counting = Arc::clone(&reads);
    let (shared, mut parameters) = instance_with_observed_text(5, move || {
        counting.fetch_add(1, Ordering::SeqCst);
    });
    let (release, holder) = hold_control_gate_until_released(&shared);

    // The watchdog only stops a hang. The observation is the pass's own
    // elapsed time against its budget, with the holder never released until
    // the pass has returned. The bound sits far under the watchdog and far
    // over the budget, and a deadline of 20 budgets (4 s) overshoots it.
    let budget = Duration::from_millis(200);
    let latest_return = Duration::from_secs(2);
    let filling = Arc::clone(&shared);
    let fill = answer_within(Duration::from_secs(5), move || {
        filling.fill_parameter_text(&mut parameters, budget);
        parameters
    });
    let _ = release.send(());
    holder
        .join()
        .expect("the holding thread must not panic")
        .expect("the hold must succeed");

    let Some((parameters, elapsed)) = fill else {
        panic!("a text pass behind a held gate never answered");
    };
    assert!(
        elapsed >= budget,
        "the pass must wait out its budget behind a busy gate, returned after {elapsed:?}"
    );
    assert!(
        elapsed < latest_return,
        "the pass must give up near its budget, returned after {elapsed:?}"
    );
    assert_eq!(
        reads.load(Ordering::SeqCst),
        0,
        "no text read reached the plugin through a busy gate"
    );
    assert!(
        parameters
            .iter()
            .all(|parameter| parameter.display_text.is_none()),
        "no parameter gets text from a gate that was busy for the whole pass"
    );
}

/// The audio thread holds the access seam for the whole pass. The pass may
/// wait on it only for what is left of its own budget, so it ends near the
/// deadline with no text rather than outlast it by the seam's own timeout.
#[test]
fn a_text_pass_waits_for_a_held_audio_seam_no_longer_than_its_budget() {
    let budget = Duration::from_millis(100);
    let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&reads);
    let (shared, mut parameters) = instance_with_observed_text(3, move || {
        counting.fetch_add(1, Ordering::SeqCst);
    });
    shared
        .access_state
        .store(PLUGIN_ACCESS_PROCESSING, Ordering::Release);

    let filling = Arc::clone(&shared);
    let fill = answer_within(Duration::from_secs(5), move || {
        filling.fill_parameter_text(&mut parameters, budget);
        parameters
    });

    let Some((parameters, elapsed)) = fill else {
        panic!("a text pass behind a held audio seam outlived its budget");
    };
    assert!(
        elapsed < Duration::from_secs(2),
        "the pass must give up near its budget, returned after {elapsed:?}"
    );
    assert_eq!(
        reads.load(Ordering::SeqCst),
        0,
        "no text read reached the plugin through a held seam"
    );
    assert!(
        parameters
            .iter()
            .all(|parameter| parameter.display_text.is_none()),
        "no parameter gets text from a seam held for the whole pass"
    );
}

/// Only a busy gate is waited for. An instance that refuses for a reason
/// waiting will not cure, here a retired one, ends the pass at once instead
/// of polling it until the deadline.
#[test]
fn a_text_pass_on_a_retired_instance_ends_at_once_without_text() {
    let (shared, mut parameters) = instance_with_observed_text(3, || {});
    shared.retire();

    let filling = Arc::clone(&shared);
    let fill = answer_within(Duration::from_secs(5), move || {
        filling.fill_parameter_text(&mut parameters, Duration::from_secs(30));
        parameters
    });

    // The watchdog is what a pass that keeps polling a refusal fails on.
    let Some((parameters, _)) = fill else {
        panic!("a text pass on a retired instance kept waiting for a refusal that will not clear");
    };
    assert!(
        parameters
            .iter()
            .all(|parameter| parameter.display_text.is_none()),
        "no parameter gets text from a retired instance"
    );
}
