use super::super::mapping::parse_batch;
use super::renderer::{build_offline_renderer, settle_offline_head};
use super::session_worker::{spawn_sectioned_render, SectionedOfflineRender};
use super::{
    hosted_instances_offline, map_offline_batch_in_state, validate_offline_batch,
    OfflineRenderHead, OfflineRenderRequest,
};
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::offline_plugins::{
    build_offline_instances, InFlightRender, OfflinePluginSeams, OfflineRenderError,
    OfflineRenderSessionHandle,
};
use crate::host::ui_thread::UiThread;
use crate::state::AppState;
use serde_json::Value;
use std::sync::Arc;

/// Begin a sectioned native offline render, retaining one renderer, scheduler
/// and offline-plugin-instance set for the whole programme.
///
/// The programme is rendered in fixed [`OFFLINE_SECTION_FRAMES`](super::OFFLINE_SECTION_FRAMES)
/// sections by a dedicated worker thread; [`next_graph_offline_section`] pulls
/// each section in order. The render is admitted under the same
/// [`MAX_OFFLINE_RENDERS_IN_FLIGHT`](crate::commands::offline_plugins::MAX_OFFLINE_RENDERS_IN_FLIGHT)
/// registry and cancellation law as [`render_graph_offline`](super::render_graph_offline),
/// and the head is settled and read once here, then consumed from the front of
/// the programme in bounded pieces as sections are pulled.
///
/// The answer is `{ "frames": <requested output frames> }`. There is no
/// programme-length ceiling but the u32 frame count the wire carries.
pub async fn begin_graph_offline(
    batch: Value,
    frames: u32,
    sample_rate: f64,
    render_id: String,
    prints_compensation_head: Option<bool>,
    ui: Arc<dyn UiThread>,
    state: &AppState,
) -> Result<Value, String> {
    begin_graph_offline_with(
        batch,
        OfflineRenderRequest {
            frames,
            sample_rate,
            head: OfflineRenderHead::from_request(prints_compensation_head),
        },
        render_id,
        ui,
        state,
        &OfflinePluginSeams::production(),
    )
    .await
    .map_err(|refusal| refusal.to_string())
}

/// [`begin_graph_offline`] over chosen plugin seams.
pub(crate) async fn begin_graph_offline_with(
    batch: Value,
    request: OfflineRenderRequest,
    render_id: String,
    ui: Arc<dyn UiThread>,
    state: &AppState,
    seams: &OfflinePluginSeams,
) -> Result<Value, GraphRefusal> {
    let OfflineRenderRequest {
        frames,
        sample_rate,
        head,
    } = request;
    let batch = parse_batch(batch)?;
    validate_offline_batch(&batch, sample_rate)?;
    let frames = frames as usize;
    if frames == 0 {
        return Err(GraphRefusal::OfflineFrameCountZero);
    }

    let session_generation = state.session_generation();
    let render = InFlightRender::begin(state, Some(render_id.clone()))
        .map_err(GraphRefusal::OfflineRender)?;
    // A replacement between admission and registration would bump the
    // generation without seeing a session to cancel. Recheck it at each point
    // this begin can yield, and finally under the registry lock that would
    // register the session.
    let replaced = |render: &InFlightRender| {
        if state.session_generation() != session_generation {
            render.control().cancel();
            true
        } else {
            false
        }
    };
    #[cfg(test)]
    if let Some(after_admission) = &seams.after_admission {
        after_admission();
    }
    let mut hosted = hosted_instances_offline(state)?;
    let ops = map_offline_batch_in_state(&batch, sample_rate as f32, state, &mut hosted)?;
    // A render cancelled before it starts — or one whose renderer was
    // replaced while it mapped — builds no plugin instance.
    if render.control().is_cancelled() || replaced(&render) {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    }
    #[cfg(test)]
    if let Some(after_mapping) = &seams.after_mapping {
        after_mapping(state);
    }
    let plugins = build_offline_instances(
        &hosted.bound(),
        sample_rate,
        state,
        Arc::clone(&ui),
        seams,
        &render,
    )
    .await
    .map_err(GraphRefusal::OfflineRender)?;
    let mut renderer = build_offline_renderer(
        ops,
        sample_rate as f32,
        Some(&plugins),
        hosted.offline_vst3_detectors(),
    )?;
    let head_frames = settle_offline_head(&mut renderer, head);
    // The session may have been cancelled, or its renderer replaced, while it
    // mapped or settled. The final lock-held check below closes the window
    // after this one.
    if render.control().is_cancelled() || replaced(&render) {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    }
    #[cfg(test)]
    if let Some(after_settle) = &seams.after_settle {
        after_settle(state);
    }

    let (handle, queued) = OfflineRenderSessionHandle::new(render.shared_control());
    let handle = Arc::new(handle);
    // Register and check cancellation under the same lock. A cancel that lands
    // after the check above and before this registration would otherwise see
    // no session to send a Cancel to, and the worker spawned after it would
    // wait forever with only its control cancelled. Once the session is in the
    // map, any later cancel finds it and queues the wake.
    let cancelled_while_registering = {
        let mut renders = state
            .offline_renders
            .lock()
            .map_err(|error| GraphRefusal::lock_poisoned("offline renders", &error))?;
        if replaced(&render) {
            true
        } else {
            renders.add_session(render_id.clone(), Arc::clone(&handle));
            if render.control().is_cancelled() {
                renders.remove_session(&render_id, &handle);
                true
            } else {
                false
            }
        }
    };
    if cancelled_while_registering {
        return Err(GraphRefusal::OfflineRender(render.cancelled()));
    }
    let session = SectionedOfflineRender::new(renderer, plugins, render, frames, head_frames);
    match spawn_sectioned_render(
        session,
        render_id.clone(),
        Arc::clone(&handle),
        queued,
        Arc::clone(&state.offline_renders),
    ) {
        Ok(_worker) => Ok(serde_json::json!({ "frames": frames })),
        Err(error) => {
            let mut renders = state
                .offline_renders
                .lock()
                .map_err(|poisoned| GraphRefusal::lock_poisoned("offline renders", &poisoned))?;
            renders.remove_session(&render_id, &handle);
            Err(GraphRefusal::OfflineRender(
                OfflineRenderError::SessionStart {
                    cause: error.to_string(),
                },
            ))
        }
    }
}

/// Pull the next bounded section of the sectioned render under `render_id`.
///
/// Answers interleaved stereo f32 little-endian bytes for the next section of
/// the requested output, after the compensation head has been consumed, or an
/// error when the programme is cancelled, refused or the id has no session.
/// Sections are sequential: a second pull while one is rendering is refused
/// with `offline-render-session-busy`. The session drops itself, its plugin
/// instances and its admission slot after the last frame, on an error, or on
/// [`cancel_graph_offline`](crate::commands::offline_plugins::cancel_graph_offline).
pub async fn next_graph_offline_section(
    render_id: String,
    state: &AppState,
) -> Result<Vec<u8>, String> {
    next_graph_offline_section_with(&render_id, state)
}

fn next_graph_offline_section_with(render_id: &str, state: &AppState) -> Result<Vec<u8>, String> {
    let handle = state
        .offline_renders
        .lock()
        .map_err(OfflineRenderError::lock("offline renders"))
        .map_err(|error| error.to_string())?
        .session(render_id)
        .ok_or_else(|| OfflineRenderError::SessionUnknown {
            render_id: render_id.to_string(),
        })
        .map_err(|error| error.to_string())?;
    handle
        .begin_pull(render_id)
        .map_err(|error| error.to_string())?;
    let (reply, answer) = std::sync::mpsc::sync_channel(1);
    if handle.request_pull(reply).is_err() {
        handle.end_pull();
        return Err(OfflineRenderError::SessionUnknown {
            render_id: render_id.to_string(),
        }
        .to_string());
    }
    let outcome = answer.recv().map_err(|_| {
        if handle.control().is_cancelled() {
            OfflineRenderError::Cancelled {
                render_id: Some(render_id.to_string()),
                frames: handle.control().rendered_frames(),
            }
        } else {
            OfflineRenderError::SessionUnknown {
                render_id: render_id.to_string(),
            }
        }
        .to_string()
    });
    handle.end_pull();
    outcome?
}
