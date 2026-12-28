//! Loading, rendering, and asynchronous test helpers.

use super::super::*;

// ── Harness ─────────────────────────────────────────────────────────────

pub(in crate::vst3_wrapper::tests) fn factory_for(
    state: &Arc<FakeState>,
) -> ComPtr<IPluginFactory> {
    ComWrapper::new(FakeFactory {
        state: Arc::clone(state),
    })
    .to_com_ptr::<IPluginFactory>()
    .expect("the fake factory implements IPluginFactory")
}

pub(in crate::vst3_wrapper::tests) fn instantiate(
    state: &Arc<FakeState>,
    class_id: TUID,
) -> Vst3Instance {
    Vst3Instance::create(
        None,
        &factory_for(state),
        Vst3HostContext::new(),
        &class_id,
        "Fake Plugin",
    )
    .expect("the fake plugin instantiates")
}

pub(in crate::vst3_wrapper::tests) fn load(state: &Arc<FakeState>, class_id: TUID) -> Vst3Wrapper {
    try_load(state, class_id).expect("the fake plugin activates")
}

pub(in crate::vst3_wrapper::tests) fn try_load(
    state: &Arc<FakeState>,
    class_id: TUID,
) -> Result<Vst3Wrapper, Vst3Error> {
    Vst3Wrapper::activated(instantiate(state, class_id), class_id, 48_000.0)
}

#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn load_in_mode(
    state: &Arc<FakeState>,
    class_id: TUID,
    mode: ProcessMode,
) -> Vst3Wrapper {
    Vst3Wrapper::activated_with_mode(instantiate(state, class_id), class_id, 48_000.0, mode)
        .expect("the fake plugin activates")
}

/// Leave the instance inactive the way a refused reactivation does.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn switch_off(wrapper: &mut Vst3Wrapper, state: &FakeState) {
    state.refuses_activation.store(true, Ordering::Release);
    wrapper
        .reactivate_for_latency()
        .expect_err("the fake refuses to become active");
    state.refuses_activation.store(false, Ordering::Release);
}

#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn switch_on(wrapper: &mut Vst3Wrapper) {
    wrapper
        .reactivate_for_latency()
        .expect("the fake becomes active");
}

/// A plugin that offers the given editor. Without one, `createView` answers
/// null, which is how VST3 says "no editor".
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn state_with_editor(
    editor: &Arc<FakeEditor>,
) -> Arc<FakeState> {
    let state = FakeState::new();
    *state.editor.lock().expect("editor mutex") = Some(Arc::clone(editor));
    state
}

/// The `(width, height)` sizes a recording window was told, in order.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) type WindowSizes = Arc<Mutex<Vec<(u32, u32)>>>;

/// The host's native-window resizer, recording every size it was told into the
/// editor's own call log so the order of the handshake is observable.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn recording_window(
    editor: &Arc<FakeEditor>,
) -> (EditorWindowResizer, WindowSizes) {
    let sizes = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&sizes);
    let editor = Arc::clone(editor);
    let resize: EditorWindowResizer = Arc::new(move |width, height| {
        editor.record("resizeWindow");
        // Applied before the call returns, which is what the production seam
        // does now: a resizer that only queued the size would leave the old one
        // readable here, and that is what the handshake test observes.
        *editor.host_window_size.lock().expect("window size mutex") = Some((width, height));
        recorded
            .lock()
            .expect("window size mutex")
            .push((width, height));
    });
    (resize, sizes)
}

/// What the engine's output buffer already holds when a block starts — the
/// previous block, which a host that neither writes nor silences leaves
/// sounding.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) const STALE_SAMPLE: f32 = -0.5;

/// Render one block into an output bus that already holds the previous block,
/// and answer both channels of what it carries afterwards.
///
/// Separate from [`render`], which zeroes its buffers and is shared by too many
/// tests to change: a test asserting silence against a buffer it zeroed itself
/// cannot tell a host that wrote silence from one that wrote nothing, and VST3
/// zeroes only its own scratch — never the caller's outputs — so "wrote nothing"
/// is the previous block playing again.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn render_over_stale_output(
    wrapper: &mut Vst3Wrapper,
    level: f32,
    frames: usize,
) -> (Vec<f32>, Vec<f32>) {
    let left = vec![level; frames];
    let right = vec![level; frames];
    let mut out_left = vec![STALE_SAMPLE; frames];
    let mut out_right = vec![STALE_SAMPLE; frames];
    {
        let inputs: [&[f32]; 2] = [&left, &right];
        let mut out_slices: Vec<&mut [f32]> = vec![&mut out_left, &mut out_right];
        wrapper.process(&inputs, &mut out_slices, frames);
    }
    (out_left, out_right)
}

/// Hand the plugin one block of a constant signal and read what came back.
/// One note as the engine hands it over, offset included.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn host_note(
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
    frame_offset: u32,
) -> HostMidiEvent {
    HostMidiEvent {
        note,
        velocity,
        channel,
        is_note_on,
        frame_offset,
        message: HostMidiMessage::Note,
    }
}

#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn render(
    wrapper: &mut Vst3Wrapper,
    level: f32,
    frames: usize,
) -> Vec<f32> {
    let left = vec![level; frames];
    let right = vec![level; frames];
    let mut out_left = vec![0.0; frames];
    let mut out_right = vec![0.0; frames];
    {
        let inputs: [&[f32]; 2] = [&left, &right];
        let mut out_slices: Vec<&mut [f32]> = vec![&mut out_left, &mut out_right];
        wrapper.process(&inputs, &mut out_slices, frames);
    }
    out_left
}

/// Poll for a condition rather than sleeping a fixed time. Nothing services
/// the editor run-loop registry in this process on its own: production gets
/// its pump from Electron's main loop calling `service_editor_run_loops`, and
/// here the test drives that same call itself, standing in for Electron.
#[cfg(target_os = "linux")]
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn wait_until(mut condition: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        crate::vst3_run_loop::service_editor_run_loops();
        if condition() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    condition()
}

/// Long enough for a wrongly-eager service to have fired, short enough not to
/// dominate the suite. Pumps the same way `wait_until` does, so a handler
/// that should not fire yet is given every chance to fire wrongly.
#[cfg(target_os = "linux")]
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn wait_briefly(mut condition: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(100);
    while std::time::Instant::now() < deadline {
        crate::vst3_run_loop::service_editor_run_loops();
        if condition() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    condition()
}

/// Pumps the editor run-loop registry for roughly `duration`, the way
/// `wait_until` and `wait_briefly` do, without waiting on any condition.
/// Used to prove that pumping after an `unregister*` call does not wake a
/// handler that is no longer registered.
#[cfg(target_os = "linux")]
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn pump_for(duration: std::time::Duration) {
    let deadline = std::time::Instant::now() + duration;
    while std::time::Instant::now() < deadline {
        crate::vst3_run_loop::service_editor_run_loops();
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
}
