//! Shared fixtures and helpers for control-gate and text-pass tests.

use super::*;

/// Hold the instance's control gate with an operation that does not return
/// until the returned sender fires — the way a vendor call that hangs holds
/// it — and return once the gate is provably taken.
pub(crate) fn hold_control_gate_until_released(
    shared: &Arc<SharedHostedPlugin<ClapWrapper>>,
) -> (
    std::sync::mpsc::Sender<()>,
    thread::JoinHandle<Result<(), PluginControlRefusal>>,
) {
    let (release, released) = std::sync::mpsc::channel::<()>();
    let holding = Arc::clone(shared);
    let holder = thread::spawn(move || {
        holding
            .with_control(Duration::from_secs(2), |_| {
                let _ = released.recv();
                Ok(())
            })
            .map_err(PluginControlError::into_refusal)
    });
    let probe_deadline = Instant::now() + Duration::from_secs(5);
    while shared.non_rt_control_lock.try_lock().is_ok() {
        if Instant::now() >= probe_deadline {
            panic!("the holding operation never took the control gate");
        }
        thread::sleep(Duration::from_millis(2));
    }
    (release, holder)
}

/// Run `call` on its own thread and wait for its answer under a watchdog,
/// so a call that never returns fails the test by name instead of hanging
/// the harness.
pub(crate) fn answer_within<ResultValue: Send + 'static>(
    watchdog: Duration,
    call: impl FnOnce() -> ResultValue + Send + 'static,
) -> Option<(ResultValue, Duration)> {
    let (answer, answered) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let started = Instant::now();
        let outcome = call();
        let _ = answer.send((outcome, started.elapsed()));
    });
    answered.recv_timeout(watchdog).ok()
}

/// A fixture instance of `count` parameters that runs `on_vendor_call`
/// inside every vendor call, text included, and the same parameters as one
/// enumeration reports them: values, no text.
pub(crate) fn instance_with_observed_text(
    count: u32,
    on_vendor_call: impl Fn() + Send + Sync + 'static,
) -> (Arc<SharedHostedPlugin<ClapWrapper>>, Vec<PluginParameter>) {
    let parameter = |id: u32, display_text: Option<String>| PluginParameter {
        id,
        name: format!("Param {id}"),
        value: 0.5,
        default_value: 0.0,
        min_value: 0.0,
        max_value: 1.0,
        unit: None,
        is_automatable: true,
        display_text,
        step_count: 0,
        is_list: false,
        is_read_only: false,
    };
    let mut wrapper = ClapWrapper::new_engine_owned_command_fixture("fixture", Vec::new(), false);
    wrapper.set_engine_owned_command_fixture_parameters(
        (0..count)
            .map(|id| parameter(id, Some(format!("text {id}"))))
            .collect(),
    );
    wrapper.observe_engine_owned_command_fixture_vendor_calls(Box::new(on_vendor_call));
    (
        Arc::new(SharedHostedPlugin::new(wrapper)),
        (0..count).map(|id| parameter(id, None)).collect(),
    )
}
