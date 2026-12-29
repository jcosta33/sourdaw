//! The Node addon surface over the command bodies.
//!
//! One class, [`SourdawNative`], owns the long-lived singletons for the life of
//! the process. Its methods carry the same names, arguments and results as the
//! command bodies they expose.
//!
//! Two shapes are deliberate. Structured arguments and results cross as JSON
//! values rather than as generated JS classes: the wire shapes are already
//! serde contracts mirrored by hand on the TypeScript side, and re-deriving them
//! here would create a second, silently diverging definition of every payload.
//! Byte payloads cross as `Buffer`, never as a JSON number array — a `Vec<u8>`
//! rendered as decimal numbers costs ~3.57x the raw length for the high-entropy
//! data plugin state and audio are made of.
//!
//! The event sink is a threadsafe function registered once at construction. It
//! takes owned arguments and is never reachable from the render callback.

mod gpu;
mod windows;

use std::sync::{Arc, Mutex, RwLock};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::Serialize;
use serde_json::Value;
use zeroize::Zeroizing;

use crate::commands;
use crate::events::{EventSink, EventStream, EventStreamError};
use crate::host::hosted_reload::HostedPluginDocument;
use crate::host::plugin_window::{NoWindowHost, PluginWindowHost};
use crate::host::runtime_scope::{RuntimeScope, RuntimeScopeRefusal};
use crate::NativeSingletons;

pub use gpu::gpu_memory_budget;

use windows::{JsWindowCallbacks, JsWindowHost, PluginWindowHostCallbacks};

use daw_core::{PluginId, PluginInstanceId};

/// The JS callback every pushed event is delivered to, as `(event, payload)`.
///
/// Weak (the last parameter) on purpose. This sink is registered once and lives
/// for the process: the CLAP latency watcher holds a clone on a detached thread
/// that never stops, so nothing can drop it. A *referenced* threadsafe function
/// pins the Node event loop, which would mean a shell's `app.quit()` could never
/// drain — the process would hang instead of exiting. Weak registration unrefs
/// at creation, so the sink observes the loop rather than keeping it alive; what
/// keeps a shell running is the shell.
type EventEmitter =
    ThreadsafeFunction<FnArgs<(String, Value)>, (), FnArgs<(String, Value)>, Status, false, true>;

/// One request's response callback, for commands that stream correlated events.
type StreamEmitter = ThreadsafeFunction<Value, (), Value, Status, false>;

fn reason<Value_>(result: std::result::Result<Value_, String>) -> Result<Value_> {
    result.map_err(Error::from_reason)
}

/// Samples as Float32 LE bytes plus the expander's scalar metadata.
/// Byte payloads stay `Buffer`; they must not round-trip as a JSON number array.
#[napi(object)]
pub struct DenoiseAudioResult {
    pub samples: Buffer,
    pub noise_floor_db: f64,
    pub processing_time_ms: i64,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectTakeWireRequest {
    first_frame: u64,
    frame_count: u32,
    endpoints: Vec<ProjectTakeWireEndpoint>,
    wav_path: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectTakeWireEndpoint {
    endpoint: String,
    left: u32,
    right: u32,
}

/// Ordered left/right pairs, each channel encoded as f32 little-endian bytes.
#[napi(object)]
pub struct ProjectTakeWireResult {
    pub first_frame: f64,
    pub channels: Vec<Buffer>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupedProjectTakeWireRequest {
    first_frame: u64,
    frame_count: u32,
    routes: Vec<GroupedProjectTakeWireRoute>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupedProjectTakeWireRoute {
    track_id: String,
    endpoint: String,
    selection: GroupedProjectTakeWireSelection,
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum GroupedProjectTakeWireSelection {
    Mono { channel: u32 },
    Stereo { left: u32, right: u32 },
}

#[napi(object)]
pub struct GroupedProjectTakeWireTrack {
    pub track_id: String,
    pub channels: Vec<Buffer>,
}

#[napi(object)]
pub struct GroupedProjectTakeWireResult {
    pub first_frame: f64,
    pub tracks: Vec<GroupedProjectTakeWireTrack>,
}

fn json<Payload: Serialize>(payload: Payload) -> Result<Value> {
    serde_json::to_value(payload)
        .map_err(|error| Error::from_reason(format!("Result did not serialize: {error}")))
}

/// Pushes command-body events onto the JS event loop.
struct TsfnEventSink {
    emit: EventEmitter,
}

impl EventSink for TsfnEventSink {
    fn emit_json(&self, event: &str, payload: Value) {
        // Non-blocking, and the status is discarded: a listener that has gone
        // away is not a reason to fail the operation that produced the event,
        // and this is called from driver threads that must not park.
        let _ = self.emit.call(
            FnArgs::from((event.to_string(), payload)),
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}

/// One request's correlated response stream.
struct TsfnEventStream {
    emit: StreamEmitter,
}

impl<Event: Serialize> EventStream<Event> for TsfnEventStream {
    fn send(&self, event: Event) -> std::result::Result<(), EventStreamError> {
        let payload = serde_json::to_value(event).map_err(EventStreamError::NotSerializable)?;
        match self
            .emit
            .call(payload, ThreadsafeFunctionCallMode::Blocking)
        {
            Status::Ok => Ok(()),
            status => Err(EventStreamError::Closed(Box::new(CallStatus(status)))),
        }
    }
}

/// A threadsafe-function call's status other than `Ok`, as the reason the call
/// was refused.
#[derive(Debug)]
struct CallStatus(Status);

impl std::fmt::Display for CallStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for CallStatus {}

/// Every long-lived native singleton, and the commands that address them.
#[napi]
pub struct SourdawNative {
    singletons: Arc<NativeSingletons>,
    export_files: std::result::Result<Mutex<commands::filesystem::ExportFileRegistry>, String>,
    /// Behind a lock because the shell registers its real window host after
    /// construction, while other methods may already be in flight; every user
    /// clones the `Arc` out and never holds the lock across an await.
    windows: RwLock<Arc<dyn PluginWindowHost>>,
}

#[napi]
impl SourdawNative {
    /// Build the native host and register the process-wide event sink.
    ///
    /// The sink is registered once, here, rather than per call: driver threads
    /// and the CLAP latency watcher outlive any single command and must still
    /// have somewhere to push.
    #[napi(constructor)]
    pub fn new(on_event: EventEmitter) -> Result<Self> {
        reason(RuntimeScope::select(None).map_err(|error| error.to_string()))?;
        reason(Self::build(on_event).map_err(|error| error.to_string()))
    }

    /// Main-process-only selection. A legacy constructor cannot accept this contract.
    #[napi(factory)]
    pub fn with_runtime_scope_v1(on_event: EventEmitter, root: String) -> Result<Self> {
        reason(
            RuntimeScope::select(Some(std::path::Path::new(&root)))
                .map_err(|error| error.to_string()),
        )?;
        reason(Self::build(on_event).map_err(|error| error.to_string()))
    }

    #[napi]
    pub fn runtime_scope_info_v1(&self) -> Result<Value> {
        let path =
            |relative| reason(RuntimeScope::path(relative).map_err(|error| error.to_string()));
        Ok(serde_json::json!({
            "version": 1,
            "root": reason(RuntimeScope::root().map_err(|error| error.to_string()))?,
            "data": path("native/data")?,
            "private": path("native/data/private")?,
            "cache": path("native/cache")?,
            "ipc": path("native/ipc")?,
            "projects": path("native/projects")?,
            "scanResponses": path("native/data/private/scan-responses")?,
            "exportStateAvailable": self.export_files.is_ok(),
        }))
    }

    fn build(on_event: EventEmitter) -> std::result::Result<Self, RuntimeScopeRefusal> {
        // Before any command can be dispatched. `ensure_allowed_root` answers
        // an application-data path from the built-in roots without touching
        // the grant registry, so a private directory created lazily by the
        // registry is still missing during the first file command a fresh
        // profile guards — and a missing directory is a name the filesystem
        // has nothing to correct the caller's spelling against.
        commands::filesystem::ensure_private_state_directory();
        let export_files = commands::filesystem::private_state_directory()
            .map_err(|error| error.to_string())
            .and_then(|directory| {
                directory.ok_or_else(|| "Private export state is unavailable".to_string())
            })
            .and_then(|directory| {
                commands::filesystem::ExportFileRegistry::open(&directory)
                    .map_err(|error| error.to_string())
            })
            .map(Mutex::new);

        let events: Arc<dyn EventSink> = Arc::new(TsfnEventSink { emit: on_event });
        let singletons = Arc::new(NativeSingletons::new(Arc::clone(&events))?);

        crate::host::latency_watcher::start(
            Arc::clone(&events),
            Arc::clone(&singletons.app_state.engine_plugins),
            Arc::clone(&singletons.app_state.engine),
        );
        crate::host::plugin_host_requests::start(
            Arc::clone(&events),
            Arc::clone(&singletons.app_state.engine_plugins),
        );
        crate::commands::midi_watcher::start(Arc::clone(&events));
        crate::commands::dormant_reattach::start(Arc::downgrade(&singletons));
        crate::host::plugin_parameter_events::start(
            events,
            Arc::clone(&singletons.app_state.engine_plugins),
            Arc::clone(&singletons.app_state.plugins),
        );

        Ok(Self {
            singletons,
            export_files,
            // Until the shell registers its window host this refuses rather
            // than pretends.
            windows: RwLock::new(Arc::new(NoWindowHost)),
        })
    }

    /// The current window host, cloned out so no caller holds the lock.
    fn window_host(&self) -> Arc<dyn PluginWindowHost> {
        Arc::clone(
            &self
                .windows
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }

    /// Register the shell's plugin-window callbacks (packet T-4).
    ///
    /// Called once at startup, before any plugin command, and on the shell's
    /// main thread — that call is what tells the addon which thread the plugin
    /// editor lifecycle belongs to, so registering from anywhere else sends
    /// every editor call to the wrong one.
    ///
    /// Each fire-and-forget callback is a weak threadsafe function for the same
    /// reason as the event sink: the window host lives for the process, and a
    /// referenced one would pin the Node event loop so the shell could never
    /// quit. The resize callback is kept as a plain reference instead, because
    /// it is called on the main thread and must not queue.
    #[napi]
    pub fn register_plugin_window_host(
        &self,
        env: &Env,
        callbacks: PluginWindowHostCallbacks<'_>,
    ) -> Result<()> {
        let host = JsWindowHost::new(
            env,
            JsWindowCallbacks {
                create: callbacks.create_editor_window,
                exists: callbacks.editor_window_exists,
                set_size: callbacks.set_editor_window_size.create_ref()?,
                set_resizable: callbacks.set_editor_window_resizable,
                set_aspect_ratio: callbacks.set_editor_window_aspect_ratio,
                show_and_focus: callbacks.show_and_focus_editor_window,
                destroy: callbacks.destroy_editor_window,
                hide: callbacks.hide_editor_window,
                show: callbacks.show_editor_window,
            },
        )?;
        let host = Arc::new(host);
        crate::host::plugin_host_requests::use_ui_thread(Arc::clone(&host) as _);
        *self
            .windows
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = host;
        Ok(())
    }

    /// Give the Linux VST3 and CLAP editor run loops one pass on the shell's main thread.
    ///
    /// The shell calls this from its own loop while any editor is open. A
    /// plugin's X11 event handlers and timers are the host's to dispatch, and
    /// `IRunLoop` exists so that they are dispatched on the thread that owns
    /// the editor's window; a pass never waits, so calling it on an idle loop
    /// costs a poll with a zero timeout. Returns how many callbacks ran, which
    /// is what makes the wiring observable from the shell's specs.
    ///
    /// Present on every platform so the shell has one surface to call. The
    /// Unix pump has no registered loops off Linux, and other platforms
    /// return zero without polling.
    #[napi]
    pub fn service_plugin_editor_run_loops(&self) -> u32 {
        #[cfg(unix)]
        {
            daw_plugin_host::editor_run_loop::service_editor_run_loops() as u32
        }
        #[cfg(not(unix))]
        {
            0
        }
    }

    /// The shell reports that the OS ended a plugin editor window (title-bar
    /// close, or the owner-destroy cascade).
    ///
    /// Async so the reset runs on the executor rather than the JS thread —
    /// the reset must never run on the shell's event thread, because it takes
    /// the plugin mutexes and the CLAP control lock. Idempotent; see
    /// [`commands::plugin_gui::reset_plugin_gui_state_after_os_close`].
    #[napi]
    pub async fn notify_plugin_window_closed(&self, instance_id: String, label: String) {
        let windows = self.window_host();
        commands::plugin_gui::reset_plugin_gui_state_after_os_close(
            &instance_id,
            &label,
            windows.as_ref(),
            &self.singletons.app_state,
            &*self.singletons.events,
        )
        .await;
    }

    /// Run the process-exit cascade: cancel every offline render and wait for
    /// it, retire discovery, close every plugin editor, sweep the retirement
    /// vec, then terminate every instance still loaded.
    ///
    /// A shell must call this on its quit path. The Tauri shell got the same
    /// steps from `RunEvent::Exit`; a Node shell has no equivalent hook, so the
    /// cascade is an explicit entry point rather than something each shell
    /// reassembles — and `load_plugin` / `unload_plugin` are reachable through
    /// this surface, so the stores and the retirement vec fill here too. The
    /// terminal step matters most here: this process does not run destructors
    /// at exit, so an instance the cascade does not terminate never is.
    ///
    /// Returns the diagnostic report; nothing in it fails the exit. Idempotent.
    #[napi]
    pub fn shutdown(&self) -> Result<Value> {
        let windows = self.window_host();
        let cleanup = match &self.export_files {
            Ok(registry) => registry
                .lock()
                .map_err(|_| "Export registry lock poisoned".to_string())
                .and_then(|mut registry| registry.abort_all().map_err(|error| error.to_string())),
            Err(_) => Ok(()), // No transaction feature owns files; ordinary shutdown still runs.
        };
        let report = self.singletons.shutdown(Some(windows.as_ref()));
        reason(cleanup)?;
        json(report)
    }

    // ── Privileged model-provider gateway ──────────────────────────────

    #[napi]
    pub async fn open_provider_gateway_session(
        &self,
        adapter_id: String,
        origin: String,
        credential_source: String,
        credential: String,
    ) -> Result<String> {
        let credential = Zeroizing::new(credential);
        reason(
            commands::provider_gateway::open_provider_gateway_session(
                adapter_id,
                origin,
                credential_source,
                credential,
                &self.singletons.provider_gateway,
            )
            .await,
        )
    }

    #[napi]
    pub async fn close_provider_gateway_session(&self, session_id: String) -> Result<()> {
        reason(
            commands::provider_gateway::close_provider_gateway_session(
                session_id,
                &self.singletons.provider_gateway,
            )
            .await,
        )
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub async fn provider_gateway_request(
        &self,
        request_id: String,
        session_id: String,
        operation: String,
        body: Option<String>,
        on_event: StreamEmitter,
    ) -> Result<()> {
        let stream = TsfnEventStream { emit: on_event };
        reason(
            commands::provider_gateway::provider_gateway_request(
                request_id,
                session_id,
                operation,
                body,
                &stream,
                &self.singletons.provider_gateway,
            )
            .await,
        )
    }

    #[napi]
    pub async fn cancel_provider_gateway_request(&self, request_id: String) -> Result<()> {
        reason(
            commands::provider_gateway::cancel_provider_gateway_request(
                request_id,
                &self.singletons.provider_gateway,
            )
            .await,
        )
    }

    // ── AI audio processing ────────────────────────────────────────────

    #[napi]
    pub async fn denoise_audio(
        &self,
        request: Value,
        samples: Buffer,
    ) -> Result<DenoiseAudioResult> {
        let request = serde_json::from_value(request)
            .map_err(|error| Error::from_reason(format!("Invalid denoise request: {error}")))?;
        // Bound on the Buffer length before copying so an over-long clip never
        // becomes an unbounded `Vec<u8>` on the way into the command body.
        reason(commands::ai_audio::denoise_pcm_sample_count(samples.len()))?;
        let result = reason(commands::ai_audio::denoise_audio(request, samples.to_vec()).await)?;
        Ok(DenoiseAudioResult {
            samples: Buffer::from(result.samples),
            noise_floor_db: result.noise_floor_db,
            processing_time_ms: result.processing_time_ms as i64,
        })
    }

    // ── Dictation ──────────────────────────────────────────────────────

    #[napi]
    pub async fn load_whisper_model(&self, model_path: String) -> Result<Value> {
        json(reason(
            commands::speech::load_whisper_model(model_path, &self.singletons.dictation).await,
        )?)
    }

    #[napi]
    pub async fn load_cached_whisper_model(&self) -> Result<Value> {
        json(reason(
            commands::speech::load_cached_whisper_model(&self.singletons.dictation).await,
        )?)
    }

    #[napi]
    pub async fn store_verified_whisper_model(&self, bytes: Buffer) -> Result<()> {
        reason(
            commands::store_verified_whisper_model::store_verified_whisper_model(bytes.to_vec())
                .await,
        )
    }

    #[napi]
    pub async fn start_dictation(&self, session_id: String) -> Result<String> {
        reason(
            commands::speech::start_dictation(
                session_id,
                Arc::clone(&self.singletons.events),
                &self.singletons.dictation,
            )
            .await,
        )
    }

    #[napi]
    pub fn stop_dictation(&self, session_id: String) -> Result<()> {
        reason(commands::speech::stop_dictation(
            session_id,
            &self.singletons.dictation,
        ))
    }

    #[napi]
    pub async fn cancel_dictation(&self, session_id: String) -> Result<()> {
        // Cancellation waits for the recording worker to drop every sensitive
        // buffer. Keep that wait off Node's event loop so Electron remains
        // responsive while the terminal cleanup completes.
        let singletons = Arc::clone(&self.singletons);
        reason(
            tokio::task::spawn_blocking(move || {
                commands::speech::cancel_dictation(session_id, &singletons.dictation)
            })
            .await
            .map_err(|error| {
                Error::from_reason(format!("Dictation cancellation worker failed: {error}"))
            })?,
        )
    }

    #[napi]
    pub async fn get_asr_status(&self) -> Result<Value> {
        json(reason(
            commands::speech::get_asr_status(&self.singletons.dictation).await,
        )?)
    }

    /// Grouped capture is available to the native host only.
    #[napi]
    pub async fn capture_grouped_project_take(
        &self,
        request: Value,
    ) -> Result<GroupedProjectTakeWireResult> {
        let request: GroupedProjectTakeWireRequest =
            serde_json::from_value(request).map_err(|_| Error::from_reason("InvalidRequest"))?;
        let request = daw_engine::GroupedProjectTakeRequest {
            first_frame: request.first_frame,
            frame_count: request.frame_count,
            routes: request
                .routes
                .into_iter()
                .map(|route| daw_engine::GroupedProjectTakeRoute {
                    track_id: route.track_id,
                    endpoint: route.endpoint,
                    selection: match route.selection {
                        GroupedProjectTakeWireSelection::Mono { channel } => {
                            daw_engine::ProjectTakeSelection::Mono(channel)
                        }
                        GroupedProjectTakeWireSelection::Stereo { left, right } => {
                            daw_engine::ProjectTakeSelection::Stereo(left, right)
                        }
                    },
                })
                .collect(),
        };
        let ticket = commands::native_project_take::capture_grouped_project_take(
            request,
            &self.singletons.app_state,
        )
        .map_err(|error| {
            Error::from_reason(match error {
                commands::native_project_take::CaptureProjectTakeError::NoEngine => {
                    "NoEngine".to_owned()
                }
                commands::native_project_take::CaptureProjectTakeError::EngineLock => {
                    "EngineLock".to_owned()
                }
                commands::native_project_take::CaptureProjectTakeError::Capture(error) => {
                    format!("{error:?}")
                }
            })
        })?;
        let take = tokio::task::spawn_blocking(move || ticket.wait())
            .await
            .map_err(|_| Error::from_reason("Interrupted"))?
            .map_err(|error| Error::from_reason(format!("{error:?}")))?;
        Ok(GroupedProjectTakeWireResult {
            first_frame: take.first_frame as f64,
            tracks: take
                .tracks
                .into_iter()
                .map(|track| GroupedProjectTakeWireTrack {
                    track_id: track.track_id,
                    channels: track
                        .channels
                        .into_iter()
                        .map(|channel| {
                            Buffer::from(
                                channel
                                    .into_iter()
                                    .flat_map(f32::to_le_bytes)
                                    .collect::<Vec<u8>>(),
                            )
                        })
                        .collect(),
                })
                .collect(),
        })
    }

    /// Capture is available to the native host only; the renderer is denied.
    #[napi]
    pub async fn capture_project_take(&self, request: Value) -> Result<ProjectTakeWireResult> {
        let request: ProjectTakeWireRequest =
            serde_json::from_value(request).map_err(|_| Error::from_reason("InvalidRequest"))?;
        let wav_path = request.wav_path;
        let request = daw_engine::ProjectTakeRequest {
            first_frame: request.first_frame,
            frame_count: request.frame_count,
            endpoints: request
                .endpoints
                .into_iter()
                .map(|endpoint| daw_engine::ProjectTakeEndpoint {
                    endpoint: endpoint.endpoint,
                    left: endpoint.left,
                    right: endpoint.right,
                })
                .collect(),
        };
        let take = if let Some(path) = wav_path {
            let singletons = Arc::clone(&self.singletons);
            tokio::task::spawn_blocking(move || {
                commands::native_project_take::capture_project_take_to_wav(
                    request,
                    path,
                    &singletons.app_state,
                )
            })
            .await
            .map_err(|_| Error::from_reason("Interrupted"))?
            .map_err(Error::from_reason)?
        } else {
            let ticket = commands::native_project_take::capture_project_take(
                request,
                &self.singletons.app_state,
            )
            .map_err(|error| {
                Error::from_reason(match error {
                    commands::native_project_take::CaptureProjectTakeError::NoEngine => {
                        "NoEngine".to_owned()
                    }
                    commands::native_project_take::CaptureProjectTakeError::EngineLock => {
                        "EngineLock".to_owned()
                    }
                    commands::native_project_take::CaptureProjectTakeError::Capture(error) => {
                        format!("{error:?}")
                    }
                })
            })?;
            tokio::task::spawn_blocking(move || ticket.wait())
                .await
                .map_err(|_| Error::from_reason("Interrupted"))?
                .map_err(|error| Error::from_reason(format!("{error:?}")))?
        };
        Ok(ProjectTakeWireResult {
            first_frame: take.first_frame as f64,
            channels: take
                .channels
                .into_iter()
                .map(|channel| {
                    let bytes: Vec<u8> = channel.into_iter().flat_map(f32::to_le_bytes).collect();
                    Buffer::from(bytes)
                })
                .collect(),
        })
    }

    // ── Filesystem ─────────────────────────────────────────────────────

    #[napi]
    pub async fn read_audio_file(&self, path: String) -> Result<Buffer> {
        Ok(Buffer::from(reason(
            commands::filesystem::read_audio_file(path).await,
        )?))
    }

    #[napi]
    pub async fn write_audio_file(&self, path: String, data: Buffer) -> Result<()> {
        reason(commands::filesystem::write_audio_file(path, data.to_vec()).await)
    }

    #[napi]
    pub async fn read_file_bytes(&self, path: String) -> Result<Buffer> {
        Ok(Buffer::from(reason(
            commands::filesystem::read_file_bytes(path).await,
        )?))
    }

    #[napi]
    pub fn begin_export_file(&self, path: String) -> Result<String> {
        let registry = self
            .export_files
            .as_ref()
            .map_err(|error| Error::from_reason(error.clone()))?;
        let mut registry = registry
            .lock()
            .map_err(|_| Error::from_reason("Export registry lock poisoned"))?;
        reason(
            registry
                .begin(path, self.singletons.app_state.session_generation())
                .map_err(|error| error.to_string()),
        )
    }

    #[napi]
    pub fn append_export_file(&self, token: String, data: Buffer) -> Result<()> {
        let registry = self
            .export_files
            .as_ref()
            .map_err(|error| Error::from_reason(error.clone()))?;
        let mut registry = registry
            .lock()
            .map_err(|_| Error::from_reason("Export registry lock poisoned"))?;
        reason(
            registry
                .append(
                    &token,
                    &data,
                    self.singletons.app_state.session_generation(),
                )
                .map_err(|error| error.to_string()),
        )
    }

    #[napi]
    pub fn seal_export_file(&self, token: String) -> Result<()> {
        let registry = self
            .export_files
            .as_ref()
            .map_err(|error| Error::from_reason(error.clone()))?;
        let mut registry = registry
            .lock()
            .map_err(|_| Error::from_reason("Export registry lock poisoned"))?;
        reason(
            registry
                .seal(&token, self.singletons.app_state.session_generation())
                .map_err(|error| error.to_string()),
        )
    }

    #[napi]
    pub fn commit_export_files(&self, tokens: Vec<String>) -> Result<()> {
        let registry = self
            .export_files
            .as_ref()
            .map_err(|error| Error::from_reason(error.clone()))?;
        let mut registry = registry
            .lock()
            .map_err(|_| Error::from_reason("Export registry lock poisoned"))?;
        reason(
            registry
                .commit(&tokens, self.singletons.app_state.session_generation())
                .map_err(|error| error.to_string()),
        )
    }

    #[napi]
    pub fn abort_export_files(&self, tokens: Vec<String>) -> Result<()> {
        let registry = self
            .export_files
            .as_ref()
            .map_err(|error| Error::from_reason(error.clone()))?;
        let mut registry = registry
            .lock()
            .map_err(|_| Error::from_reason("Export registry lock poisoned"))?;
        reason(registry.abort(&tokens).map_err(|error| error.to_string()))
    }

    #[napi]
    pub async fn write_file_bytes(&self, path: String, data: Buffer) -> Result<()> {
        reason(commands::filesystem::write_file_bytes(path, &data).await)
    }

    #[napi]
    pub async fn list_directory(&self, path: String) -> Result<Value> {
        json(reason(commands::filesystem::list_directory(path).await)?)
    }

    /// Grant access to one path the user picked. Main process only.
    ///
    /// The shell withholds this from the renderer's command surface, and that
    /// is the whole point of it: a page that could mint its own grant would be
    /// back to the blanket directory access this replaced. The shell calls it
    /// for the path a native dialog is about to return.
    #[napi]
    pub async fn grant_path(&self, path: String, mode: String, recursive: bool) -> Result<()> {
        reason(commands::filesystem::grant_path(path, mode, recursive).await)
    }

    // ── Agent asset saga ───────────────────────────────────────────────

    /// Mint an opaque handle for one path a file grant already admits.
    ///
    /// The only command in this group that takes a path. Every other one takes
    /// a handle id, so an agent's reach is the set of paths a user picked.
    #[napi]
    pub async fn agent_asset_register_handle(
        &self,
        path: String,
        mode: String,
        owner: Value,
    ) -> Result<Value> {
        json(reason(
            commands::agent_asset_saga::agent_asset_register_handle(path, mode, owner).await,
        )?)
    }

    #[napi]
    pub async fn agent_asset_import(
        &self,
        handle_id: String,
        owner: Value,
        declared: Value,
    ) -> Result<Value> {
        json(reason(
            commands::agent_asset_saga::agent_asset_import(handle_id, owner, declared).await,
        )?)
    }

    #[napi]
    pub async fn agent_asset_stage_export(
        &self,
        destination_handle_id: String,
        owner: Value,
        expected_sha256: String,
        data: Buffer,
    ) -> Result<Value> {
        json(reason(
            commands::agent_asset_saga::agent_asset_stage_export(
                destination_handle_id,
                owner,
                expected_sha256,
                &data,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn agent_asset_finalize_export(
        &self,
        saga_id: String,
        owner: Value,
        authorization: Value,
    ) -> Result<Value> {
        json(reason(
            commands::agent_asset_saga::agent_asset_finalize_export(saga_id, owner, authorization)
                .await,
        )?)
    }

    #[napi]
    pub async fn agent_asset_cleanup(
        &self,
        saga_id: Option<String>,
        owner: Value,
    ) -> Result<Value> {
        json(reason(
            commands::agent_asset_saga::agent_asset_cleanup(saga_id, owner).await,
        )?)
    }

    // ── Plugin hosting ─────────────────────────────────────────────────

    #[napi]
    pub async fn scan_plugins(&self, paths: Vec<String>, retry_quarantined: bool) -> Result<Value> {
        json(reason(
            commands::plugins::scan_plugins(paths, retry_quarantined, &self.singletons.app_state)
                .await,
        )?)
    }

    /// Shell plumbing for the scan utility's terminate path, never a renderer
    /// command. Synchronous so it completes before the process exits.
    #[napi]
    pub fn stop_plugin_scan_helpers(&self) {
        crate::stop_plugin_scan_helpers();
    }

    #[napi]
    pub async fn get_default_plugin_paths(&self) -> Result<Vec<String>> {
        reason(commands::plugins::get_default_plugin_paths().await)
    }

    #[napi]
    pub async fn is_scan_path_authorized(&self, path: String) -> Result<bool> {
        reason(commands::plugins::is_scan_path_authorized(path).await)
    }

    /// Grant one plugin folder the user picked. Main process only.
    ///
    /// The shell withholds this from the renderer's command surface, and that
    /// is the whole point of it: a page that could mint its own plugin folder
    /// could have the scan and the loader execute native code from anywhere.
    /// The shell calls it with the path a native folder dialog just returned,
    /// and gets back the canonical path that was granted.
    #[napi]
    pub async fn grant_plugin_folder(&self, path: String) -> Result<String> {
        reason(commands::plugin_folders::grant_plugin_folder(path).await)
    }

    /// The granted plugin folders, each with the reason it is unavailable
    /// when it is.
    #[napi]
    pub async fn get_plugin_folder_grants(&self) -> Result<Value> {
        json(reason(
            commands::plugin_folders::get_plugin_folder_grants().await,
        )?)
    }

    /// Revoke one granted plugin folder. Safe for the renderer: revoking only
    /// narrows what the scan may reach.
    #[napi]
    pub async fn revoke_plugin_folder_grant(&self, path: String) -> Result<()> {
        reason(commands::plugin_folders::revoke_plugin_folder_grant(path).await)
    }

    #[napi]
    pub async fn load_plugin(
        &self,
        hosted_window_id: String,
        hosted_document_id: String,
        plugin_id: String,
        instance_id: String,
        reload: Option<Value>,
    ) -> Result<Value> {
        let reload = reload
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| {
                Error::from_reason(format!("Invalid hosted plugin identity: {error}"))
            })?;
        let windows = self.window_host();
        json(reason(
            commands::plugins::load_plugin(
                PluginId(plugin_id),
                PluginInstanceId(instance_id),
                HostedPluginDocument {
                    window_id: hosted_window_id,
                    document_id: hosted_document_id,
                },
                reload,
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn unload_plugin(&self, instance_id: Option<String>) -> Result<Value> {
        let windows = self.window_host();
        json(reason(
            commands::plugins::unload_plugin(
                instance_id.map(PluginInstanceId),
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn set_plugin_parameter(
        &self,
        instance_id: String,
        param_id: u32,
        value: f64,
    ) -> Result<()> {
        reason(
            commands::plugins::set_plugin_parameter(
                PluginInstanceId(instance_id),
                param_id,
                value,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn get_plugin_parameters(&self, instance_id: String) -> Result<Value> {
        json(reason(
            commands::plugins::get_plugin_parameters(
                PluginInstanceId(instance_id),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn format_plugin_parameter_value(
        &self,
        instance_id: String,
        param_id: u32,
        value: f64,
    ) -> Result<Value> {
        json(reason(
            commands::plugins::format_plugin_parameter_value(
                PluginInstanceId(instance_id),
                param_id,
                value,
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn get_plugin_state_bytes(&self, instance_id: String) -> Result<Buffer> {
        Ok(Buffer::from(reason(
            commands::plugins::get_plugin_state_bytes(
                PluginInstanceId(instance_id),
                &self.singletons.app_state,
            )
            .await,
        )?))
    }

    #[napi]
    pub async fn read_clap_aux_outputs(&self, instance_id: String) -> Result<Value> {
        json(reason(commands::plugins::read_clap_aux_outputs(
            &instance_id,
            &self.singletons.app_state,
        ))?)
    }

    /// Re-read the processing tail of each named instance; see
    /// `commands::plugins::read_plugin_tails`.
    #[napi]
    pub async fn read_plugin_tails(&self, instance_ids: Vec<String>) -> Result<Value> {
        json(reason(
            commands::plugins::read_plugin_tails(instance_ids, &self.singletons.app_state).await,
        )?)
    }

    #[napi]
    pub async fn set_plugin_state_bytes(
        &self,
        hosted_window_id: String,
        hosted_document_id: String,
        instance_id: String,
        plugin_state: Buffer,
    ) -> Result<()> {
        reason(
            commands::plugins::set_plugin_state_bytes(
                instance_id,
                &plugin_state,
                HostedPluginDocument {
                    window_id: hosted_window_id,
                    document_id: hosted_document_id,
                },
                &self.singletons.app_state,
            )
            .await,
        )
    }

    // The native engine has no explicit start command: `apply_graph_commands`
    // lazily starts it on the first batch (#1984), and a machine where it
    // cannot start rejects that batch observably. The old `start_native_engine`
    // method was deleted with that decision.

    /// Apply one `AudioGraphCommandBatch` (the AudioGraphBackend.ts wire
    /// shape) to the live native engine. Returns the apply-result mirror of
    /// `AudioGraphApplyResult`; a refusal is a `rejected` result, not a
    /// transport error.
    #[napi]
    pub async fn apply_graph_commands(&self, batch: Value) -> Result<Value> {
        reason(
            commands::graph::apply_graph_commands(
                batch,
                &self.singletons.app_state,
                &self.singletons.crumbs,
            )
            .await,
        )
    }

    /// Register decoded timeline material for `schedule-clip` to reference by
    /// source id. `pcm` is interleaved f32 little-endian at `sample_rate`,
    /// `channels` 1 or 2. Returns `{ "frames": n }`.
    #[napi]
    pub async fn register_timeline_sample(
        &self,
        sample_id: String,
        sample_rate: f64,
        channels: u32,
        pcm: Buffer,
    ) -> Result<Value> {
        reason(
            commands::graph::register_timeline_sample(
                sample_id,
                sample_rate,
                channels,
                pcm.to_vec(),
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn timeline_sample_lifecycle(&self, request: Value) -> Result<Value> {
        reason(
            commands::timeline_sample_lifecycle::timeline_sample_lifecycle(
                request,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn register_timeline_material(
        &self,
        lease: String,
        sample_id: String,
        version: String,
        sample_rate: f64,
        channels: u32,
        pcm: Buffer,
    ) -> Result<Value> {
        reason(
            commands::timeline_sample_lifecycle::register_timeline_material(
                lease,
                sample_id,
                version,
                sample_rate,
                channels,
                pcm.to_vec(),
                &self.singletons.app_state,
            )
            .await,
        )
    }

    /// Open an empty Levain sample bank under `bank_key`, replacing any bank
    /// already registered there. Returns `{ "bankKey": … }`.
    #[napi]
    pub async fn begin_levain_bank(
        &self,
        bank_key: String,
        instrument_id: String,
    ) -> Result<Value> {
        reason(
            commands::levain::begin_levain_bank(
                bank_key,
                instrument_id,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    /// Register one decoded file into a staged Levain sample bank. `pcm` is
    /// interleaved f32 little-endian at `sample_rate`, `channels` 1 or 2.
    /// Returns `{ "frames": n }`.
    #[napi]
    pub async fn register_levain_sample(
        &self,
        bank_key: String,
        sample_id: String,
        sample_rate: f64,
        channels: u32,
        pcm: Buffer,
    ) -> Result<Value> {
        reason(
            commands::levain::register_levain_sample(
                bank_key,
                sample_id,
                sample_rate,
                channels,
                pcm.to_vec(),
                &self.singletons.app_state,
            )
            .await,
        )
    }

    /// Close a staged Levain sample bank against its zone layout, after which
    /// a graph device naming this bank key builds its instrument from it.
    #[napi]
    pub async fn commit_levain_bank(&self, bank_key: String, layout: Value) -> Result<Value> {
        reason(
            commands::levain::commit_levain_bank(bank_key, layout, &self.singletons.app_state)
                .await,
        )
    }

    /// Drop the Levain sample bank under `bank_key`, with its material and
    /// every conversion of it. Returns `{ "bankKey": …, "released": bool }`;
    /// a bank this process does not hold is `released: false`, not an error.
    #[napi]
    pub async fn release_levain_bank(&self, bank_key: String) -> Result<Value> {
        reason(commands::levain::release_levain_bank(bank_key, &self.singletons.app_state).await)
    }

    /// Render a command batch deterministically with no audio device: the
    /// D3.b null-test oracle. Returns interleaved stereo f32 little-endian
    /// PCM; a refused batch is an error carrying the batch's refusal reasons.
    /// `render_id`, when given, is what `cancel_graph_offline` names to stop
    /// it; a cancelled render's error starts `offline-render-cancelled`.
    /// `prints_compensation_head` set trims the master's compensation depth
    /// from the head, so the PCM starts on the master's timeline frame zero.
    #[napi]
    pub async fn render_graph_offline(
        &self,
        batch: Value,
        frames: u32,
        sample_rate: f64,
        render_id: Option<String>,
        prints_compensation_head: Option<bool>,
    ) -> Result<Buffer> {
        let windows = self.window_host();
        let ui: Arc<dyn crate::host::ui_thread::UiThread> = windows;
        Ok(Buffer::from(reason(
            commands::graph::render_graph_offline(
                batch,
                frames,
                sample_rate,
                render_id,
                prints_compensation_head,
                ui,
                &self.singletons.app_state,
            )
            .await,
        )?))
    }

    /// Begin a sectioned native offline render: one renderer, scheduler and
    /// offline-plugin-instance set retained for the whole programme. Pull each
    /// bounded section with `next_graph_offline_section`; `cancel_graph_offline`
    /// cancels or releases it. Returns `{ "frames": n }`.
    #[napi]
    pub async fn begin_graph_offline(
        &self,
        batch: Value,
        frames: u32,
        sample_rate: f64,
        render_id: String,
        prints_compensation_head: Option<bool>,
    ) -> Result<Value> {
        let windows = self.window_host();
        let ui: Arc<dyn crate::host::ui_thread::UiThread> = windows;
        reason(
            commands::graph::begin_graph_offline(
                batch,
                frames,
                sample_rate,
                render_id,
                prints_compensation_head,
                ui,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    /// Pull the next bounded section of the sectioned render under `render_id`,
    /// as interleaved stereo f32 little-endian bytes.
    #[napi]
    pub async fn next_graph_offline_section(&self, render_id: String) -> Result<Buffer> {
        Ok(Buffer::from(reason(
            commands::graph::next_graph_offline_section(render_id, &self.singletons.app_state)
                .await,
        )?))
    }

    /// Cancel the offline render started under `render_id`, between its
    /// blocks. A cancel that arrives before its render starts still cancels
    /// it; one for an unknown or finished id does nothing.
    #[napi]
    pub fn cancel_graph_offline(&self, render_id: String) -> Result<()> {
        reason(commands::offline_plugins::cancel_graph_offline(
            render_id,
            &self.singletons.app_state,
        ))
    }

    /// Map one graph batch against the graph a prior wire-command sequence
    /// built, with nothing rendered: the report and refusal wire of the
    /// offline seam. Returns the apply-result mirror with the incoming
    /// batch's touched-strip reports and no `runtimeRevision`; a refusal is
    /// a `rejected` result, a prior that no longer maps is a transport
    /// error. `session` (`{ sessionId, revision }`, nullable) resumes a kept
    /// mapping session so `prior` can stay empty across one render's applies;
    /// a session this process no longer holds is a transport error the caller
    /// answers by resending its full prior.
    #[napi]
    pub async fn map_graph_batch(
        &self,
        prior: Value,
        batch: Value,
        sample_rate: f64,
        session: Option<Value>,
    ) -> Result<Value> {
        reason(
            commands::graph::map_graph_batch(
                prior,
                batch,
                sample_rate,
                session,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn send_plugin_midi(
        &self,
        engine_plugin_id: u32,
        note: u8,
        velocity: u8,
        channel: i16,
        is_note_on: bool,
    ) -> Result<()> {
        reason(
            commands::plugins::send_plugin_midi(
                engine_plugin_id as usize,
                note,
                velocity,
                channel,
                is_note_on,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn set_plugin_bypass(&self, instance_id: String, bypassed: bool) -> Result<()> {
        reason(
            commands::plugins::set_plugin_bypass(instance_id, bypassed, &self.singletons.app_state)
                .await,
        )
    }

    #[napi]
    pub async fn engine_rt_diagnostics(&self) -> Result<Value> {
        json(reason(
            commands::engine_diagnostics::engine_rt_diagnostics(&self.singletons.app_state).await,
        )?)
    }

    #[napi]
    pub async fn engine_transport_position(&self) -> Result<Value> {
        json(reason(
            commands::engine_transport::engine_transport_position(&self.singletons.app_state).await,
        )?)
    }

    #[napi]
    pub async fn engine_master_pcm_chunk(&self, max_frames: u32, reset: bool) -> Result<Buffer> {
        Ok(Buffer::from(reason(
            commands::engine_transport::engine_master_pcm_chunk(
                max_frames,
                reset,
                &self.singletons.app_state,
            )
            .await,
        )?))
    }

    #[napi]
    pub async fn engine_transport_set_maps(&self, maps: Value) -> Result<Value> {
        let payload = serde_json::from_value(maps).map_err(|error| {
            Error::from_reason(format!("transport maps are malformed: {error}"))
        })?;
        json(reason(
            commands::engine_transport::set_transport_maps(payload, &self.singletons.app_state)
                .await,
        )?)
    }

    #[napi]
    pub async fn arm_retrospective_capture(&self, track_id: String, channels: u32) -> Result<()> {
        reason(
            commands::engine_retrospective::arm_retrospective_capture(
                track_id,
                channels,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn disarm_retrospective_capture(&self) -> Result<()> {
        reason(
            commands::engine_retrospective::disarm_retrospective_capture(
                &self.singletons.app_state,
            )
            .await,
        )
    }

    /// Publish the shell's current document for hosted plugin commands. Only
    /// the shell can call this; renderer requests carry the witness it supplied.
    #[napi]
    pub fn set_hosted_plugin_document(
        &self,
        window_id: String,
        document_id: Option<String>,
    ) -> Result<()> {
        reason(
            self.singletons
                .app_state
                .set_hosted_plugin_document(document_id.map(|document_id| HostedPluginDocument {
                    window_id,
                    document_id,
                })),
        )
    }

    /// Begin a renderer session on the shell's behalf, answering the
    /// generation a retrospective arm from that session must still match when
    /// it lands.
    ///
    /// The shell calls this directly — it is denied to the renderer like the
    /// other shell-plumbing methods — the moment it creates a session window,
    /// and again when a session window's page finishes loading, which is how
    /// a same-window reload replaces its renderer. The bump is what refuses
    /// an arm the previous renderer left in flight once its successor's
    /// startup disarm has run (#4752).
    #[napi]
    pub fn begin_renderer_session(&self) -> u64 {
        let generation = self.singletons.app_state.begin_renderer_session();
        if let Ok(registry) = &self.export_files {
            if let Ok(mut registry) = registry.lock() {
                if let Err(error) = registry.abort_all() {
                    eprintln!("[Export] Renderer reload cleanup failed: {error}");
                }
            }
        }
        generation
    }

    /// Empty the engine slot when the output stream behind it is gone, so the
    /// next `apply_graph_commands` boots a fresh engine on the current default
    /// device. Answers
    /// `{ "outcome": "retired" | "no-engine" | "rendering", "retiredInstanceIds": string[] }`,
    /// the latter naming the engine-owned plugin records the retire drained
    /// (ascending, empty unless `outcome` is `"retired"`), and never errors:
    /// every state the slot can be in is an outcome.
    ///
    /// Takes the window host for the same reason `unload_plugin` does: a
    /// drained instance's editor is closed on the shell's UI thread before its
    /// runtime is retired, so the format's own teardown never runs `gui.destroy`
    /// on this worker.
    #[napi]
    pub async fn retire_native_engine(&self) -> Result<Value> {
        let windows = self.window_host();
        json(
            commands::engine_lifecycle::retire_native_engine(
                &self.singletons.app_state,
                &self.singletons.crumbs,
                windows.as_ref(),
            )
            .await,
        )
    }

    // ── Plugin GUI ─────────────────────────────────────────────────────

    #[napi]
    pub async fn is_plugin_gui_supported(&self, instance_id: String) -> Result<bool> {
        reason(
            commands::plugin_gui::is_plugin_gui_supported(instance_id, &self.singletons.app_state)
                .await,
        )
    }

    #[napi]
    pub async fn open_plugin_gui(&self, instance_id: String) -> Result<Value> {
        let windows = self.window_host();
        json(reason(
            commands::plugin_gui::open_plugin_gui(
                instance_id,
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    /// The shell's window was resized by the user; the plugin decides what it
    /// will run at, and the shell snaps its window to the answer.
    #[napi]
    pub async fn resize_plugin_gui(
        &self,
        instance_id: String,
        width: u32,
        height: u32,
    ) -> Result<Value> {
        let windows = self.window_host();
        json(reason(
            commands::plugin_gui::resize_plugin_gui(
                instance_id,
                width,
                height,
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    /// The shell's window is on a display of a different density than the one
    /// the editor was opened at.
    #[napi]
    pub async fn apply_plugin_gui_scale(
        &self,
        instance_id: String,
        scale_factor: f64,
    ) -> Result<Value> {
        let windows = self.window_host();
        json(reason(
            commands::plugin_gui::apply_plugin_gui_scale(
                instance_id,
                scale_factor,
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn close_plugin_gui(&self, instance_id: String) -> Result<()> {
        let windows = self.window_host();
        reason(
            commands::plugin_gui::close_plugin_gui(
                instance_id,
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn close_all_plugin_guis(&self) -> Result<Value> {
        let windows = self.window_host();
        json(reason(
            commands::plugin_gui::close_all_plugin_guis(
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn hide_all_plugin_guis(&self) -> Result<()> {
        let windows = self.window_host();
        reason(
            commands::plugin_gui::hide_all_plugin_guis(
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn show_all_plugin_guis(&self) -> Result<()> {
        let windows = self.window_host();
        reason(
            commands::plugin_gui::show_all_plugin_guis(
                windows.as_ref(),
                &self.singletons.app_state,
            )
            .await,
        )
    }

    // ── MIDI bridge ────────────────────────────────────────────────────

    #[napi]
    pub fn list_midi_inputs(&self) -> Result<Value> {
        json(reason(commands::midi::list_midi_inputs())?)
    }

    #[napi]
    pub fn open_midi_input(&self, port_index: u32) -> Result<String> {
        reason(commands::midi::open_midi_input(
            port_index as usize,
            Arc::clone(&self.singletons.events),
            &self.singletons.midi,
        ))
    }

    #[napi]
    pub fn close_midi_input(&self) -> Result<()> {
        reason(commands::midi::close_midi_input(&self.singletons.midi))
    }

    #[napi]
    pub async fn open_push_transport(&self, model: String) -> Result<()> {
        reason(
            commands::midi::open_push_transport(
                model,
                Arc::clone(&self.singletons.events),
                &self.singletons.push,
            )
            .await,
        )
    }

    #[napi]
    pub async fn send_push_midi(&self, bytes: Buffer) -> Result<()> {
        reason(
            commands::midi::send_push_midi(
                &bytes,
                Arc::clone(&self.singletons.events),
                &self.singletons.push,
            )
            .await,
        )
    }

    #[napi]
    pub async fn write_push2_display(&self, bytes: Buffer) -> Result<()> {
        reason(
            commands::midi::write_push2_display(
                &bytes,
                Arc::clone(&self.singletons.events),
                &self.singletons.push,
            )
            .await,
        )
    }

    #[napi]
    pub async fn close_push_transport(&self) -> Result<()> {
        reason(commands::midi::close_push_transport(&self.singletons.push).await)
    }

    // ── Ableton Link bridge ────────────────────────────────────────────

    #[napi]
    pub async fn enable_link(&self) -> Result<Value> {
        json(reason(
            commands::link::enable_link(&self.singletons.link).await,
        )?)
    }

    #[napi]
    pub async fn disable_link(&self) -> Result<()> {
        reason(commands::link::disable_link(&self.singletons.link).await)
    }

    #[napi]
    pub async fn set_link_tempo(&self, tempo: f64) -> Result<()> {
        reason(commands::link::set_link_tempo(tempo, &self.singletons.link).await)
    }

    #[napi]
    pub async fn get_link_status(&self) -> Result<Value> {
        json(reason(
            commands::link::get_link_status(&self.singletons.link).await,
        )?)
    }

    #[napi]
    pub async fn link_start_playing(&self) -> Result<()> {
        reason(commands::link::link_start_playing(&self.singletons.link).await)
    }

    #[napi]
    pub async fn link_stop_playing(&self) -> Result<()> {
        reason(commands::link::link_stop_playing(&self.singletons.link).await)
    }

    // ── CRDT collaboration ─────────────────────────────────────────────

    #[napi]
    pub fn collab_create_project(&self, name: String, sample_rate: u32) -> Result<bool> {
        reason(commands::collab::collab_create_project(
            &self.singletons.collab,
            name,
            sample_rate,
        ))
    }

    #[napi]
    pub fn collab_save_bundle(&self, path: String) -> Result<bool> {
        reason(commands::collab::collab_save_bundle(
            &self.singletons.collab,
            path,
        ))
    }

    #[napi]
    pub fn collab_load_bundle(&self, path: String) -> Result<Value> {
        json(reason(commands::collab::collab_load_bundle(
            &self.singletons.collab,
            path,
        ))?)
    }

    #[napi]
    pub fn collab_get_document_state(&self, doc_id: String) -> Result<Value> {
        reason(commands::collab::collab_get_document_state(
            &self.singletons.collab,
            doc_id,
        ))
    }

    #[napi]
    pub fn collab_merge_bundle(&self, path: String) -> Result<Value> {
        json(reason(commands::collab::collab_merge_bundle(
            &self.singletons.collab,
            path,
        ))?)
    }

    #[napi]
    pub fn collab_apply_change(&self, doc_id: String, change_bytes: Buffer) -> Result<bool> {
        reason(commands::collab::collab_apply_change(
            &self.singletons.collab,
            doc_id,
            change_bytes.to_vec(),
        ))
    }

    #[napi]
    pub fn collab_start_advertising(
        &self,
        session_id: String,
        host_name: String,
        project_name: String,
        port: u16,
        approval_required: bool,
    ) -> Result<bool> {
        reason(commands::collab::collab_start_advertising(
            &self.singletons.collab,
            session_id,
            host_name,
            project_name,
            port,
            approval_required,
        ))
    }

    #[napi]
    pub fn collab_stop_advertising(&self) -> Result<bool> {
        reason(commands::collab::collab_stop_advertising(
            &self.singletons.collab,
        ))
    }

    #[napi]
    pub fn collab_start_browsing(&self) -> Result<bool> {
        reason(commands::collab::collab_start_browsing(
            &self.singletons.collab,
        ))
    }

    #[napi]
    pub fn collab_stop_browsing(&self) -> Result<bool> {
        reason(commands::collab::collab_stop_browsing(
            &self.singletons.collab,
        ))
    }

    #[napi]
    pub fn collab_get_nearby_sessions(&self) -> Result<Value> {
        json(reason(commands::collab::collab_get_nearby_sessions(
            &self.singletons.collab,
        ))?)
    }

    // Discovery shutdown is deliberately not exposed on its own: it is one step
    // of the exit cascade, and a shell that can reach it alone can quit having
    // run only it. `shutdown()` is the entry point.

    // ── Crumbs ─────────────────────────────────────────────────────────

    #[napi]
    pub async fn create_crumbs(&self, instance_id: String) -> Result<Value> {
        json(reason(
            commands::crumbs::create_crumbs(
                instance_id,
                &self.singletons.crumbs,
                &self.singletons.app_state,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn destroy_crumbs(&self, instance_id: String) -> Result<()> {
        reason(
            commands::crumbs::destroy_crumbs(
                instance_id,
                &self.singletons.crumbs,
                &self.singletons.app_state,
            )
            .await,
        )
    }

    #[napi]
    pub async fn load_sample(
        &self,
        instance_id: String,
        file_path: String,
        expected_incarnation: String,
    ) -> Result<Value> {
        json(reason(
            commands::crumbs::load_sample(
                instance_id,
                file_path,
                expected_incarnation,
                &self.singletons.crumbs,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn crumbs_pad_audition_on(
        &self,
        instance_id: String,
        note: u8,
        velocity: u8,
    ) -> Result<u32> {
        reason(
            commands::crumbs::crumbs_pad_audition_on(
                instance_id,
                note,
                velocity,
                &self.singletons.crumbs,
            )
            .await,
        )
    }

    #[napi]
    pub async fn crumbs_pad_audition_off(
        &self,
        instance_id: String,
        audition_id: u32,
    ) -> Result<()> {
        reason(
            commands::crumbs::crumbs_pad_audition_off(
                instance_id,
                audition_id,
                &self.singletons.crumbs,
            )
            .await,
        )
    }

    #[napi]
    pub async fn set_crumbs_param(
        &self,
        instance_id: String,
        param: String,
        value: f64,
    ) -> Result<()> {
        reason(
            commands::crumbs::set_crumbs_param(
                instance_id,
                param,
                value as f32,
                &self.singletons.crumbs,
            )
            .await,
        )
    }

    #[napi]
    pub async fn set_crumbs_mode(&self, instance_id: String, mode: String) -> Result<()> {
        reason(commands::crumbs::set_crumbs_mode(instance_id, mode, &self.singletons.crumbs).await)
    }

    #[napi]
    pub async fn get_waveform_peaks(
        &self,
        instance_id: String,
        sample_id: u32,
        level: u32,
        channel: Option<u8>,
    ) -> Result<Buffer> {
        Ok(Buffer::from(reason(
            commands::crumbs::get_waveform_peaks(
                instance_id,
                sample_id,
                level as usize,
                channel,
                &self.singletons.crumbs,
            )
            .await,
        )?))
    }

    #[napi]
    pub async fn detect_onsets(
        &self,
        instance_id: String,
        sample_id: u32,
        algorithm: String,
    ) -> Result<Value> {
        json(reason(
            commands::crumbs::detect_onsets(
                instance_id,
                sample_id,
                algorithm,
                &self.singletons.crumbs,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn detect_sample_pitch(&self, instance_id: String, sample_id: u32) -> Result<Value> {
        json(reason(
            commands::crumbs::detect_sample_pitch(instance_id, sample_id, &self.singletons.crumbs)
                .await,
        )?)
    }

    #[napi]
    pub async fn crumbs_all_sound_off(&self, instance_id: String) -> Result<()> {
        reason(commands::crumbs::crumbs_all_sound_off(instance_id, &self.singletons.crumbs).await)
    }

    #[napi]
    pub async fn get_crumbs_position(&self, instance_id: String) -> Result<BigInt> {
        let position = reason(
            commands::crumbs::get_crumbs_position(instance_id, &self.singletons.crumbs).await,
        )?;
        // Sample position is a u64 frame count: past 2^53 frames a JS number
        // would start rounding, and a rounded playhead is a wrong playhead.
        Ok(BigInt::from(position))
    }

    #[napi]
    pub async fn get_crumbs_dropped_sample_writes(&self, instance_id: String) -> Result<u32> {
        reason(
            commands::crumbs::get_crumbs_dropped_sample_writes(
                instance_id,
                &self.singletons.crumbs,
            )
            .await,
        )
    }

    #[napi]
    pub async fn detect_smart_loop_points(
        &self,
        instance_id: String,
        sample_id: u32,
    ) -> Result<Value> {
        json(reason(
            commands::crumbs::detect_smart_loop_points(
                instance_id,
                sample_id,
                &self.singletons.crumbs,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn arm_recording(
        &self,
        instance_id: String,
        threshold: f64,
        target_pad: u8,
        max_duration_secs: f64,
        expected_incarnation: String,
    ) -> Result<Value> {
        json(reason(
            commands::crumbs::arm_recording(
                commands::crumbs::ArmRecordingRequest {
                    instance_id,
                    threshold: threshold as f32,
                    target_pad,
                    max_duration_secs: max_duration_secs as f32,
                    expected_incarnation,
                },
                &self.singletons.crumbs,
                &self.singletons.app_state,
                Arc::clone(&self.singletons.events),
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn stop_recording(&self, instance_id: String, take_id: String) -> Result<()> {
        reason(
            commands::crumbs::stop_recording(instance_id, take_id, &self.singletons.crumbs).await,
        )
    }

    #[napi]
    pub async fn get_crumbs_recording_state(&self, instance_id: String) -> Result<Value> {
        json(reason(
            commands::crumbs::get_crumbs_recording_state(instance_id, &self.singletons.crumbs)
                .await,
        )?)
    }

    // ── Pitch edit ─────────────────────────────────────────────────────

    #[napi]
    pub async fn analyze_pitch(&self, analysis_id: String, audio_path: String) -> Result<Value> {
        json(reason(
            commands::pitch_edit::analyze_pitch(
                Arc::clone(&self.singletons.events),
                analysis_id,
                audio_path,
            )
            .await,
        )?)
    }

    #[napi]
    pub async fn commit_pitch_edit(&self, request: Value) -> Result<()> {
        let request = serde_json::from_value(request).map_err(|error| {
            Error::from_reason(format!("Invalid pitch commit request: {error}"))
        })?;
        reason(commands::pitch_edit::commit_pitch_edit(request).await)
    }

    // ── Tuning ─────────────────────────────────────────────────────────

    #[napi]
    pub fn parse_scl(&self, content: String, root_note: u8, root_freq: f64) -> Result<Value> {
        json(reason(commands::tuning::parse_scl(
            content, root_note, root_freq,
        ))?)
    }
}

#[cfg(test)]
mod project_take_wire_tests {
    use super::ProjectTakeWireRequest;
    use serde_json::json;

    #[tokio::test]
    async fn grouped_addon_command_validates_and_returns_ordered_pcm_bytes() {
        use std::future::{poll_fn, Future};
        use std::sync::{Arc, RwLock};
        use std::task::Poll;

        struct Fixture {
            native: super::SourdawNative,
            driver: daw_engine::CaptureLifecycleDriver,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                let engine = self
                    .native
                    .singletons
                    .app_state
                    .engine
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take();
                drop(engine);
            }
        }

        let (engine, driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let epoch = engine.instance_id();
        let singletons = Arc::new(crate::NativeSingletons {
            app_state: Default::default(),
            collab: Default::default(),
            link: Default::default(),
            midi: Default::default(),
            push: Default::default(),
            dictation: Default::default(),
            crumbs: Default::default(),
            provider_gateway: Default::default(),
            events: Arc::new(crate::events::NoopEventSink),
        });
        *singletons.app_state.engine.lock().unwrap() = Some(engine);
        let mut fixture = Fixture {
            native: super::SourdawNative {
                singletons,
                export_files: Err("not used by this test".into()),
                windows: RwLock::new(Arc::new(crate::host::plugin_window::NoWindowHost)),
            },
            driver,
        };
        let opens = fixture.driver.fixture_open_count();
        let invalid_requests = [
            json!({"first_frame":12,"frame_count":2,"routes":[{"track_id":"a","endpoint":"first","selection":{"kind":"mono","channel":"bad"}}]}),
            json!({"first_frame":12,"frame_count":2,"routes":[{"track_id":"a","endpoint":"first","selection":{"kind":"mono","channel":0,"unexpected":true}}]}),
        ];
        for invalid in invalid_requests {
            let mut future = Box::pin(fixture.native.capture_grouped_project_take(invalid));
            let result = poll_fn(|cx| Poll::Ready(future.as_mut().poll(cx))).await;
            match result {
                Poll::Ready(Err(error)) => assert_eq!(error.reason, "InvalidRequest"),
                _ => panic!("malformed request must be refused immediately"),
            }
            drop(future);
            assert_eq!(fixture.driver.fixture_open_count(), opens);
        }

        let request = json!({"first_frame":12,"frame_count":2,"routes":[
            {"track_id":"mono","endpoint":"second","selection":{"kind":"mono","channel":1}},
            {"track_id":"stereo","endpoint":"first","selection":{"kind":"stereo","left":2,"right":0}}
        ]});
        let mut future = Box::pin(fixture.native.capture_grouped_project_take(request));
        assert!(poll_fn(|cx| Poll::Ready(future.as_mut().poll(cx)))
            .await
            .is_pending());
        fixture.driver.service_owner_commands();
        let second = fixture.driver.project_stream_epoch(0).unwrap();
        let first = fixture.driver.project_stream_epoch(1).unwrap();
        fixture
            .driver
            .deliver_project_input(0, 200, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], epoch, second)
            .unwrap();
        fixture
            .driver
            .deliver_project_input(1, 100, &[7.0, 8.0, 9.0, 10.0, 11.0, 12.0], epoch, first)
            .unwrap();
        fixture.driver.service_owner_commands();
        let take = match tokio::time::timeout(std::time::Duration::from_secs(5), future.as_mut())
            .await
        {
            Ok(result) => result.unwrap(),
            Err(_) => {
                fixture.driver.service_owner_commands();
                fixture.driver.interrupt_project_take();
                let drained =
                    tokio::time::timeout(std::time::Duration::from_secs(5), future.as_mut()).await;
                assert!(drained.is_ok(), "interrupted capture did not drain");
                panic!("grouped capture did not complete before deadline");
            }
        };
        assert_eq!(take.first_frame, 12.0);
        assert_eq!(
            take.tracks
                .iter()
                .map(|track| track.track_id.as_str())
                .collect::<Vec<_>>(),
            vec!["mono", "stereo"]
        );
        assert_eq!(take.tracks[0].channels.len(), 1);
        assert_eq!(take.tracks[1].channels.len(), 2);

        let bytes = |values: &[f32]| {
            values
                .iter()
                .flat_map(|value| value.to_le_bytes())
                .collect::<Vec<_>>()
        };
        assert_eq!(take.tracks[0].channels[0].as_ref(), bytes(&[2.0, 5.0]));
        assert_eq!(take.tracks[1].channels[0].as_ref(), bytes(&[9.0, 12.0]));
        assert_eq!(take.tracks[1].channels[1].as_ref(), bytes(&[7.0, 10.0]));
    }

    #[test]
    fn accepts_host_wav_destination_and_preserves_strict_wire_shape() {
        let base = json!({"first_frame": 0, "frame_count": 2, "endpoints": [{"endpoint": "first", "left": 0, "right": 1}]});
        let legacy = serde_json::from_value::<ProjectTakeWireRequest>(base.clone()).unwrap();
        assert!(legacy.wav_path.is_none());
        let mut with_path = base.clone();
        with_path["wav_path"] = json!("/tmp/take.wav");
        let with_path = serde_json::from_value::<ProjectTakeWireRequest>(with_path).unwrap();
        assert_eq!(with_path.wav_path.as_deref(), Some("/tmp/take.wav"));
        let mut unknown = base;
        unknown["unexpected"] = json!(true);
        assert!(serde_json::from_value::<ProjectTakeWireRequest>(unknown).is_err());
    }
}
