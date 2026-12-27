//! Control visits carried to the shell UI thread and their hop bounds.

use super::support::*;
use super::*;

/// A shell whose thread is another thread, which times how long each task
/// occupies it and counts them: the cost the rest of the app pays for an
/// editor call's hop.
#[derive(Default)]
struct TimedUiThread {
    occupancy: Mutex<Vec<Duration>>,
    ran_on: Mutex<Vec<std::thread::ThreadId>>,
}

impl TimedUiThread {
    fn hops(&self) -> usize {
        self.occupancy.lock().expect("the occupancy log").len()
    }
}

impl UiThread for TimedUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<crate::host::ui_thread::UiThreadTask>,
    ) -> Result<(), UiThreadError> {
        std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let started = Instant::now();
                    task.run();
                    self.occupancy
                        .lock()
                        .expect("the occupancy log")
                        .push(started.elapsed());
                    self.ran_on
                        .lock()
                        .expect("the thread log")
                        .push(std::thread::current().id());
                })
                .join()
                .expect("the shell thread does not panic");
        });
        Ok(())
    }
}

/// The longest a typical landed call may sit on the shell's thread when it
/// is not running the plugin: one failed compare-exchange and a return.
const UI_THREAD_OCCUPANCY_BOUND: Duration = Duration::from_millis(10);

/// #7427's remainder: a plugin block that hangs holds the seam, and the
/// landed call used to poll for it on the shell's thread for the caller's
/// whole timeout. The shell's thread now spends only a try per hop, the
/// caller waits off it, and the refusal arrives at the caller's own timeout.
/// The scheduler can pause any one hop, so the median is judged, not the
/// slowest; the total catches fewer, longer waits once they reach half the
/// timeout. Shorter ones look like a scheduler pause and pass. Mutation:
/// poll the seam inside `ControlVisit::hop`'s landed closure, for 20 ms on
/// every hop (the median fails) or 200 ms on the first alone (the total
/// fails).
#[test]
fn a_hop_that_finds_the_seam_held_frees_the_shell_thread_and_refuses_at_the_timeout() {
    let (_slot, shared, _notes) = seam_recording_slot();
    let ui = TimedUiThread::default();
    let timeout = Duration::from_millis(300);
    let _audio_block = shared
        .try_claim_control()
        .expect("the audio side takes a free seam");

    let started = Instant::now();
    let outcome = shared.with_control_on_ui_thread(timeout, &ui, |_| ());

    assert_eq!(
        outcome,
        Err(PluginControlError::Refused(
            PluginControlRefusal::TimedOut {
                plugin: shared.name.clone()
            }
        )),
        "a seam held past the timeout is the refusal the caller always got"
    );
    assert!(
        started.elapsed() >= timeout,
        "the caller waits out its own timeout before refusing"
    );
    assert!(ui.hops() >= 2, "the caller hops again while it waits");
    let occupancy = ui.occupancy.lock().expect("the occupancy log");
    let mut sorted = occupancy.clone();
    sorted.sort();
    assert!(
        sorted[(sorted.len() - 1) / 2] < UI_THREAD_OCCUPANCY_BOUND,
        "a typical hop may not hold the shell's thread waiting for the seam: {occupancy:?}"
    );
    assert!(
        occupancy.iter().sum::<Duration>() < timeout / 2,
        "the hops together may not hold the shell's thread for the caller's wait: {occupancy:?}"
    );
}

/// The seam freed while the caller waits: a later hop finds it and the call
/// runs, on the shell's thread, and never ran for the hops that found it held.
#[test]
fn a_seam_freed_while_the_caller_waits_lets_the_call_run_on_a_later_hop() {
    let (_slot, shared, _notes) = seam_recording_slot();
    let ui = TimedUiThread::default();
    let audio_block = shared
        .try_claim_control()
        .expect("the audio side takes a free seam");
    let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let outcome = std::thread::scope(|scope| {
        let counted = Arc::clone(&runs);
        let caller = scope.spawn(|| {
            shared.with_control_on_ui_thread(Duration::from_secs(10), &ui, move |_| {
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                7
            })
        });
        let waiting_since = Instant::now();
        while ui.hops() < 1 {
            assert!(
                waiting_since.elapsed() < Duration::from_secs(10),
                "the caller must hop at all"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(
            runs.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "a hop that finds the seam held must not run the plugin call"
        );
        drop(audio_block);
        caller.join().expect("the caller does not panic")
    });

    assert_eq!(outcome, Ok(7), "the call completes once the seam is free");
    assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(ui.hops() >= 2, "it ran on a later hop than the first");
    assert!(
        shared.try_claim_control().is_some(),
        "the seam is free again once the call has run"
    );
}

/// A shell whose caller is the UI thread: every task runs inline.
struct InlineUiThread;

impl UiThread for InlineUiThread {}

/// A close issued from the shell's own thread (an OS window close, the quit
/// cascade) while the audio thread is inside a block must wait out the
/// block, not fail on the first busy try. Mutation: refuse at once when the
/// caller is the UI thread — this fails.
#[test]
fn a_visit_on_the_ui_thread_waits_out_a_short_audio_block() {
    let (_slot, shared, _notes) = seam_recording_slot();
    let audio_block = shared
        .try_claim_control()
        .expect("the audio side takes a free seam");

    let outcome = std::thread::scope(|scope| {
        scope.spawn(move || {
            std::thread::sleep(Duration::from_millis(5));
            drop(audio_block);
        });
        shared.with_control_on_ui_thread(Duration::from_secs(2), &InlineUiThread, |_| 9)
    });

    assert_eq!(
        outcome,
        Ok(9),
        "the call runs once the block's seam is free"
    );
}

/// A seam held past the bound refuses within about the bound, not the
/// control timeout: the shell's thread is not parked for a hung block.
#[test]
fn a_visit_on_the_ui_thread_refuses_within_the_bound_when_the_seam_stays_held() {
    let (_slot, shared, _notes) = seam_recording_slot();
    let _audio_block = shared
        .try_claim_control()
        .expect("the audio side takes a free seam");

    let started = Instant::now();
    let outcome = shared.with_control_on_ui_thread(Duration::from_secs(2), &InlineUiThread, |_| ());
    let waited = started.elapsed();

    assert_eq!(
        outcome,
        Err(PluginControlError::Refused(
            PluginControlRefusal::TimedOut {
                plugin: shared.name.clone()
            }
        ))
    );
    assert!(
        waited >= UI_THREAD_SEAM_WAIT && waited < UI_THREAD_SEAM_WAIT * 4,
        "refused after {waited:?}, expected about {UI_THREAD_SEAM_WAIT:?}"
    );
}
