//! Test-only fixtures; crate-visible only inside the tests module tree.

use super::*;

pub(crate) static SECTIONED_RENDER_SEQUENCE: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn sectioned_render_id(label: &str) -> String {
    format!(
        "{label}-{}",
        SECTIONED_RENDER_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

/// Begin one retained sectioned render under `render_id`.
pub(crate) fn request_sectioned<Ui: UiThread + 'static>(
    batch_json: Value,
    frames: u32,
    head: OfflineRenderHead,
    render_id: &str,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
) -> Result<(), String> {
    block_on_test(begin_graph_offline_with(
        batch_json,
        OfflineRenderRequest {
            frames,
            sample_rate: EXPORT_RATE,
            head,
        },
        render_id.to_string(),
        Arc::clone(ui) as Arc<dyn UiThread>,
        state,
        seams,
    ))
    .map(|_| ())
    .map_err(|refusal| refusal.to_string())
}

/// Pull a sectioned render's whole left channel. An empty section is progress
/// while the compensation head is still being consumed.
pub(crate) fn render_sectioned_frames_from<Ui: UiThread + 'static>(
    batch_json: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: &str,
) -> Result<Vec<f32>, String> {
    render_sectioned_frames_stereo_from(batch_json, frames, head, state, ui, seams, render_id)
        .map(|(left, _)| left)
}

/// Pull a sectioned render's whole stereo pair. An empty section is progress
/// while the compensation head is still being consumed.
pub(crate) fn render_sectioned_frames_stereo_from<Ui: UiThread + 'static>(
    batch_json: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: &str,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    request_sectioned(batch_json, frames, head, render_id, state, ui, seams)?;
    block_on_test(async {
        let expected = frames as usize * 2 * 4;
        let mut bytes = Vec::with_capacity(expected);
        while bytes.len() < expected {
            bytes.extend_from_slice(
                &next_graph_offline_section(render_id.to_string(), state).await?,
            );
        }
        Ok(decode_stereo_frames(&bytes))
    })
}

/// Wait until a render's session and admission slot are both gone.
pub(crate) fn wait_until_render_released(state: &AppState, render_id: &str) {
    let started = Instant::now();
    loop {
        let released = {
            let renders = state.offline_renders.lock().expect("renders");
            renders.session(render_id).is_none() && renders.in_flight(render_id).is_none()
        };
        if released {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "render '{render_id}' was not released"
        );
        thread::sleep(Duration::from_millis(5));
    }
}
