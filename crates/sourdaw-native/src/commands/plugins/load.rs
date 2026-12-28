use super::admission::activation_refusal_reason;
use super::admission::ensure_hosted_plugin_session_headroom;
use super::admission::ensure_plugin_instance_id_available;
use super::admission::read_load_tail;
use super::admission::refuse_load;
use super::gates::lock_plugin_lifecycle;
use super::gates::observe_gate_release;
use super::gates::PLUGIN_RUNTIME_GATE;
use super::host_runtime::construct_runtime_on_ui_thread;
use super::host_runtime::create_hosted_runtime;
use super::host_runtime::editor_support_on_ui_thread;
use super::host_runtime::host_backend;
use super::host_runtime::inspect_fresh_vst3_on_ui_thread;
use super::host_runtime::native_activation_sample_rate;
use super::host_runtime::PreOpenChecks;
use super::host_runtime::RuntimeConstructor;
use super::hosted_recovery::guard_loading_document;
use super::hosted_recovery::prepare_hosted_recovery;
use super::hosted_recovery::require_current_hosted_document;
use super::hosted_recovery::wrap_hosted_runtime;
use super::plugin_error::PluginCommandError;
use super::plugin_types::PluginActivationDisposition;
use super::plugin_types::PluginActivationReply;
use super::plugin_types::PluginInstance;
use super::registration::install_host_request_wake;
use super::registration::register_runtime_with_engine;
use super::registration::EngineHandover;
use super::registration::RegisteredPlugin;
use super::registry::rescan_plugin_file;
use super::registry::resolve_plugin_registry_entry;
use super::registry::PluginRescan;
use crate::commands::instance_id::check_instance_id;
use crate::host::hosted_reload::HostedPluginDocument;
use crate::host::hosted_reload::HostedReloadIdentity;
use crate::host::hosted_reload::HostedReloadReceipt;
use crate::host::hosted_reload::HostedReloadRequest;
use crate::host::hosted_reload::HostedVst3Stream;
use crate::host::native_bridge::PARAMETER_TEXT_BUDGET;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::HostedPluginRuntime;
use daw_plugin_host::ProcessMode;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Instant;

pub async fn load_plugin(
    plugin_id: PluginId,
    instance_id: PluginInstanceId,
    admission: HostedPluginDocument,
    reload: Option<HostedReloadRequest>,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
) -> Result<PluginActivationReply, String> {
    let registry_store = Arc::clone(&state.plugin_registry_store);
    activate_plugin_with_backend(
        PluginActivation {
            plugin_id,
            instance_id,
            scope: Some((&admission, reload.as_ref())),
        },
        windows_host,
        state,
        PluginScanPolicy::production(),
        move |format: &str, path: &Path, plugin_id: &str, descriptor_id: &str| {
            rescan_plugin_file(&registry_store, format, path, plugin_id, descriptor_id)
        },
        create_hosted_runtime,
    )
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
pub(crate) async fn load_plugin_with_backend(
    plugin_id: PluginId,
    instance_id: PluginInstanceId,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
    scan_policy: PluginScanPolicy,
    rescan: impl PluginRescan,
    create_runtime: impl RuntimeConstructor,
) -> Result<PluginInstance, PluginCommandError> {
    activate_plugin_with_backend(
        PluginActivation {
            plugin_id,
            instance_id,
            scope: None,
        },
        windows_host,
        state,
        scan_policy,
        rescan,
        create_runtime,
    )
    .await
    .map(|reply| reply.instance)
}

pub(crate) struct PluginActivation<'a> {
    pub(crate) plugin_id: PluginId,
    pub(crate) instance_id: PluginInstanceId,
    pub(crate) scope: Option<(&'a HostedPluginDocument, Option<&'a HostedReloadRequest>)>,
}

/// `create_runtime` is a parameter so a test can inject a fixture runtime —
/// one whose editor-support ask records its caller — without loading a real
/// plugin library, the same way [`scan_plugins_with_backend`]'s
/// `scan_descriptor`/`scan_instance` let a scan test inject a scan outcome.
/// `scan_policy` and `rescan` are parameters for the same reason: the registry
/// entry is vetted against a policy over a test's own folder, and a changed
/// file's rescan is a double rather than a child process. Production reaches
/// this only through [`load_plugin`], which always supplies the platform
/// policy, [`rescan_plugin_file`] and [`create_hosted_runtime`]; nothing lets a
/// load skip the vetting itself.
///
/// Holds no lock of its own: the runtime and lifecycle guards live inside
/// [`load_plugin_under_runtime_gate`] and are gone by the time this resumes,
/// so the sweep below runs with `PLUGIN_RUNTIME_GATE` free.
pub(crate) async fn activate_plugin_with_backend(
    activation: PluginActivation<'_>,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
    scan_policy: PluginScanPolicy,
    rescan: impl PluginRescan,
    create_runtime: impl RuntimeConstructor,
) -> Result<PluginActivationReply, PluginCommandError> {
    let scope = activation.scope;
    let reply = load_plugin_under_runtime_gate(
        activation,
        windows_host,
        state,
        scan_policy,
        rescan,
        create_runtime,
    )
    .await?;

    if reply.disposition == PluginActivationDisposition::Loaded
        && reply.instance.engine_plugin_id.is_some()
    {
        // A load is the moment the process is about to want the memory a
        // previous unload could not free yet. Sweep once the new instance is
        // safely in the scheduler, the engine lock is released, and —
        // crucially — `PLUGIN_RUNTIME_GATE` itself is free: the gate is fair,
        // so running a retired plugin's teardown under it would park a
        // queued `unload_all_plugin_runtimes` writer, and every later
        // `try_read` attach, for as long as that third-party teardown takes.
        state.sweep_retired_engine_plugins(windows_host);
    }

    if let Some((document, _)) = scope {
        require_current_hosted_document(document, state)?;
    }
    Ok(reply)
}

/// Resolve, recover or load a plugin under the lifecycle gate, without sweeping.
///
/// The rate check and the registry resolution run first, holding nothing —
/// resolution can wait on a bounded child-process rescan, and the gate is fair.
/// Both guards are taken after resolution. Recovery pins the existing runtime
/// under those guards, gives them up for the vendor inspection, and takes
/// them again to settle ownership. Fresh load keeps the lifecycle lease until
/// it returns. Every refusal that owns a fresh wrapper passes through
/// [`refuse_load`], which releases the runtime gate before vendor teardown.
/// The caller may sweep retired runtimes once both guards are gone.
pub(crate) async fn load_plugin_under_runtime_gate(
    activation: PluginActivation<'_>,
    windows_host: &dyn PluginWindowHost,
    state: &AppState,
    scan_policy: PluginScanPolicy,
    rescan: impl PluginRescan,
    create_runtime: impl RuntimeConstructor,
) -> Result<PluginActivationReply, PluginCommandError> {
    let PluginActivation {
        plugin_id,
        instance_id,
        scope,
    } = activation;
    // The id is checked before anything else: a refused load must leave no
    // instance, dormant or live, that the renderer cannot be told about.
    check_instance_id(&instance_id.0).map_err(PluginCommandError::InvalidInstanceId)?;

    // The rate is decided before anything is resolved, locked or constructed:
    // it is the native engine's own clock, never a caller's input, and a load
    // that cannot state its rate must not reach a plugin's entry point at all.
    let sample_rate = native_activation_sample_rate(state)?;

    // Resolution runs before the runtime gate is taken, not under it. It reads
    // the registry file and can wait on a bounded child-process rescan, and it
    // touches no runtime state at all — no `plugins`, no `engine_plugins`, no
    // engine — so nothing the gate protects is in scope. Holding the gate in
    // read mode across that wait was the whole exposure: `PLUGIN_RUNTIME_GATE`
    // is a fair `RwLock`, so one queued writer (`unload_all_plugin_runtimes`,
    // which the quit path runs) blocks behind the rescan and every later reader
    // blocks behind the writer.
    let vetted =
        resolve_plugin_registry_entry(&plugin_id.0, state, scan_policy.clone(), rescan).await?;
    let entry = vetted.entry.clone();
    let _runtime_guard = observe_gate_release(PLUGIN_RUNTIME_GATE.read().await);
    let _lifecycle_guard = lock_plugin_lifecycle(&instance_id.0).await;
    if let Some((document, request)) = scope {
        require_current_hosted_document(document, state)?;
        if let Some(request) = request {
            if let Some(recovery) = prepare_hosted_recovery(
                state,
                document,
                request,
                &plugin_id,
                &instance_id,
                &vetted,
            )? {
                drop(_lifecycle_guard);
                drop(_runtime_guard);
                let instance = recovery
                    .complete(state, document, &plugin_id, &instance_id, windows_host)
                    .await?;
                return Ok(PluginActivationReply {
                    instance,
                    disposition: PluginActivationDisposition::Adopted,
                });
            }
        }
    }
    ensure_plugin_instance_id_available(state, &instance_id.0)?;

    // The session limit on engine-owned hosted instances comes before any
    // engine dependency and before the plugin library is even constructed:
    // the effect table's hosted-plugin reserve is sized to exactly this
    // number, so a load past
    // it must refuse here, where the error reaches the user rather than dying
    // as a counter on the callback. Checked against the instance map, which
    // counts the session's hosted instances whether or not a stream is
    // currently running — the limit is the session's, not the stream's.
    // This early check is ergonomics; the ceiling itself is re-decided
    // inside the insert section's critical section
    // (`insert_engine_plugin_record`), which is what closes the
    // count-then-act race this check cannot.
    {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(PluginCommandError::lock("engine_plugins"))?;
        ensure_hosted_plugin_session_headroom(&engine_plugins)?;
    }

    let backend = host_backend(&entry.format)?;

    // A descriptor id is the key a plugin's own entry point resolves a class by:
    // a reverse-DNS identifier for CLAP, a class CID for VST3. The display name
    // is not one: substituting it produced a wrapper failure that named a plugin
    // that was found and blamed something else, and two plugins sharing a display
    // name would have resolved to each other. An empty id means the scan of this
    // file yielded no usable descriptor, so say that, and say which file.
    if entry.descriptor_id.is_empty() {
        return Err(PluginCommandError::MissingDescriptorId {
            backend,
            path: entry.path,
            plugin_id: plugin_id.0,
        });
    }

    // Constructed on the shell's UI thread: see `construct_runtime_on_ui_thread`.
    let mut wrapper = construct_runtime_on_ui_thread(
        windows_host,
        backend,
        PreOpenChecks {
            scan_policy,
            registry_store: Arc::clone(&state.plugin_registry_store),
        },
        vetted.clone(),
        sample_rate,
        ProcessMode::Realtime,
        create_runtime,
    )?;
    if let Some((document, _)) = scope {
        if let Err(reason) = require_current_hosted_document(document, state) {
            return Err(refuse_load(
                wrapper,
                reason,
                _runtime_guard,
                windows_host,
                state,
            ));
        }
    }
    let mut vst3_stream_id = None;
    let reload_receipt = scope.and_then(|(owner, request)| {
        let adoption = request.and_then(|request| {
            if !wrapper.supports_hosted_reload_state_restore()
                || check_instance_id(&request.device_id).is_err()
            {
                return None;
            }
            Some(HostedReloadIdentity {
                project_id: request.project_id()?,
                device_id: request.device_id.clone(),
                plugin_id: plugin_id.0.clone(),
                accepted_state_sha256: None,
            })
        });
        if adoption.is_none() && !matches!(backend, super::plugin_types::HostBackend::Vst3) {
            return None;
        }
        let vst3_stream = if matches!(backend, super::plugin_types::HostBackend::Vst3) {
            wrapper.parameter_event_queue().and_then(|queue| {
                HostedVst3Stream::new(queue, Arc::clone(&state.hosted_document_revision))
            })
        } else {
            None
        };
        vst3_stream_id = vst3_stream.as_ref().map(|stream| stream.id.clone());
        Some(Arc::new(Mutex::new(HostedReloadReceipt {
            owner: owner.clone(),
            adoption,
            is_vst3: matches!(backend, super::plugin_types::HostBackend::Vst3),
            vst3_stream,
        })))
    });

    if scope.is_some()
        && matches!(backend, super::plugin_types::HostBackend::Vst3)
        && vst3_stream_id.is_none()
    {
        return Err(refuse_load(
            wrapper,
            PluginCommandError::Recorded(
                "VST3 parameter stream owner could not be established".into(),
            ),
            _runtime_guard,
            windows_host,
            state,
        ));
    }

    let name = wrapper.get_name().to_string();
    // A wrapper is built even when the plugin's own `activate` says no, so this
    // is where a load learns it. Refused whether or not an engine is running,
    // because nothing ever activates a parked runtime afterwards: the flag is
    // written at construction and by the engine-owned latency restart, so an
    // instance parked in this state is refused by every attach for the rest of
    // the session — each one paying a lifecycle lease, two map locks and the
    // engine lock under the graph registry, every batch, forever.
    //
    // Refused through `refuse_load`, like every other exit from here to the
    // handover: the runtime gate goes before the plugin's teardown, and the
    // instance's lifecycle lease stays held until this function returns.
    if !wrapper.is_activated() {
        let reason = activation_refusal_reason(&name);
        return Err(refuse_load(
            wrapper,
            reason,
            _runtime_guard,
            windows_host,
            state,
        ));
    }
    let stream = reload_receipt.as_ref().and_then(|receipt| {
        receipt
            .lock()
            .ok()
            .and_then(|receipt| receipt.vst3_stream.clone())
    });
    let qualified_visit = match (scope, stream) {
        (Some((document, _)), Some(stream)) => {
            match inspect_fresh_vst3_on_ui_thread(
                windows_host,
                &mut wrapper,
                stream,
                document,
                state,
            ) {
                Ok(result) => result,
                Err(reason) => {
                    return Err(refuse_load(
                        wrapper,
                        reason,
                        _runtime_guard,
                        windows_host,
                        state,
                    ))
                }
            }
        }
        _ => None,
    };
    let (params, has_gui, baseline) = if let Some(result) = qualified_visit {
        result
    } else {
        let mut params = wrapper.get_parameters();
        let text_started = Instant::now();
        for parameter in &mut params {
            if text_started.elapsed() >= PARAMETER_TEXT_BUDGET {
                break;
            }
            parameter.display_text = wrapper.parameter_value_text(parameter.id, parameter.value);
        }
        let has_gui = match editor_support_on_ui_thread(windows_host, &mut wrapper) {
            Ok(has_gui) => has_gui,
            Err(reason) => {
                return Err(refuse_load(
                    wrapper,
                    reason,
                    _runtime_guard,
                    windows_host,
                    state,
                ))
            }
        };
        (params, has_gui, None)
    };
    if let (Some(receipt), Some(baseline)) = (&reload_receipt, baseline) {
        if let Ok(mut receipt) = receipt.lock() {
            if let Some(stream) = &mut receipt.vst3_stream {
                stream.install_baseline(baseline);
            }
        }
    }
    // Query the plugin's latency on the control thread while it is active (the
    // wrapper just activated it) — both formats define the value only for an
    // active plugin. Captured before the wrapper moves into the engine-owned
    // runtime below.
    //
    // The conversion to milliseconds happens HERE, against `sample_rate` —
    // the exact rate the native side activated this plugin at. Milliseconds
    // rather than frames because the value is reported again over the
    // latency-change event, from a path that has no caller to ask, and a
    // compensation figure must not depend on which side divided.
    let latency_samples = wrapper.latency_samples();
    let latency_ms = wrapper.latency_ms();
    // Read on the same control-thread visit, and left in frames: see
    // `PluginInstance::tail_samples` for why this one does not convert.
    let (tail_samples, tail_sequence) = read_load_tail(&wrapper);

    // Wake the latency watcher when this instance flags a runtime latency
    // change, so the plugin's own notification — CLAP's `latency.changed()`
    // plus `request_restart()`, VST3's `restartComponent(kLatencyChanged)` —
    // reaches the frontend as a `plugin-latency-changed` event. Installed
    // before the wrapper is handed to the audio thread.
    let notified_instance_id = instance_id.0.clone();
    if !wrapper.set_latency_change_notifier(Box::new(move || {
        crate::host::latency_watcher::notify_latency_change(&notified_instance_id);
    })) {
        eprintln!(
            "[Plugin] latency notifier already installed for instance {}",
            instance_id.0
        );
    }

    if let Some((document, _)) = scope {
        if let Err(reason) = require_current_hosted_document(document, state) {
            return Err(refuse_load(
                wrapper,
                reason,
                _runtime_guard,
                windows_host,
                state,
            ));
        }
    }

    // Send the plugin to the native audio thread for real-time processing.
    //
    // The engine lock is held for the registration and for nothing else. Both
    // of the other outcomes carry the runtime out of the block untouched,
    // because dropping one destroys the plugin: CLAP and VST3 both run
    // deactivate, destroy and the entry point's deinit on the calling thread,
    // and the quit cascade takes this same lock from the shell's JS thread
    // (`shutdown::remove_runtimes_from_scheduler`). A teardown that long, under
    // this lock, is the shell's whole UI thread waiting on a plugin's own
    // shutdown.
    let outcome = {
        // A poisoned engine slot is an exit like any other here, and it holds an
        // activated runtime: `?` on it would drop that runtime by reverse
        // declaration order, under the gate.
        let mut engine_guard = match state.engine.lock() {
            Ok(engine_guard) => engine_guard,
            Err(error) => {
                let reason = PluginCommandError::poisoned("engine", &error);
                return Err(refuse_load(
                    wrapper,
                    reason,
                    _runtime_guard,
                    windows_host,
                    state,
                ));
            }
        };
        match engine_guard.as_mut() {
            Some(engine) => match register_runtime_with_engine(
                engine,
                state,
                &instance_id.0,
                wrapper,
                RegisteredPlugin {
                    name: &name,
                    parameters: &params,
                    has_gui,
                    chain_kind: entry.chain_kind,
                    latency_frames: latency_samples as usize,
                    load_resolution: &vetted,
                    reload_receipt: reload_receipt.as_ref(),
                    loading_document: scope.map(|(document, _)| document),
                },
            ) {
                Ok(registration) => EngineHandover::Registered(registration),
                Err(refusal) => EngineHandover::Refused(refusal),
            },
            None => EngineHandover::NoEngine(Box::new(wrapper)),
        }
    };

    let engine_plugin_id = match outcome {
        EngineHandover::Registered(registration) => {
            install_host_request_wake(&instance_id.0, &registration.runtime);
            Some(registration.engine_plugin_id)
        }
        EngineHandover::Refused(refusal) => {
            // The engine lock left scope with the block above; `refuse_load`
            // takes the runtime gate from here so that the release is stated
            // rather than left to the order the scopes happen to end in.
            let Some(runtime) = refusal.runtime else {
                // The refusal could not get the runtime back out of its owner
                // and retired it instead (see `RegistrationRefusal::recovered`),
                // so this path tears nothing down and has nothing to order.
                return Err(refusal.reason);
            };
            return Err(refuse_load(
                runtime,
                refusal.reason,
                _runtime_guard,
                windows_host,
                state,
            ));
        }
        EngineHandover::NoEngine(wrapper) => {
            let wrapper = *wrapper;
            eprintln!("[Plugin] Warning: native engine not running, plugin won't process audio");
            // Dormant, not lost: `attach_dormant_plugins` registers this
            // instance on the engine's first graph batch, from the very
            // record written here.
            //
            // No ceiling here: what the dormant count could make unbounded is
            // the ring room an attach reserves, and the attach reserves it
            // `DORMANT_ATTACH_CHUNK` instances at a time, while the engine
            // takes at most `HOSTED_PLUGIN_RESERVE` of them. Each instance
            // costs the memory its own load already spent, as it would live.
            //
            // The map this parks into is the one exit left holding the runtime,
            // so a poisoned `plugins` refuses through the same helper: until the
            // insert below lands, this wrapper is still the load's to tear down.
            let plugin = wrap_hosted_runtime(wrapper, reload_receipt);
            // Recovery and restore also take document scope before the map.
            // Navigation may be waiting for an earlier reader to let go.
            let current_document =
                match guard_loading_document(scope.map(|(document, _)| document), state) {
                    Ok(current) => current,
                    Err(reason) => {
                        return Err(refuse_load(
                            plugin.into_inner(),
                            reason,
                            _runtime_guard,
                            windows_host,
                            state,
                        ));
                    }
                };
            let mut plugins = match state
                .plugins
                .lock()
                .map_err(PluginCommandError::lock("plugins"))
            {
                Ok(plugins) => plugins,
                Err(reason) => {
                    drop(current_document);
                    return Err(refuse_load(
                        plugin.into_inner(),
                        reason,
                        _runtime_guard,
                        windows_host,
                        state,
                    ));
                }
            };
            plugins.insert(
                instance_id.0.clone(),
                PluginInstanceData {
                    plugin: Arc::new(plugin),
                    name: name.clone(),
                    parameters: params.clone(),
                    has_gui,
                    chain_kind: entry.chain_kind,
                    load_resolution: vetted,
                },
            );
            None
        }
    };

    let instance = PluginInstance {
        instance_id: instance_id.clone(),
        plugin_id: plugin_id.clone(),
        name,
        parameters: params,
        is_active: true,
        latency_samples,
        latency_ms,
        tail_samples,
        tail_sequence,
        engine_plugin_id,
        vst3_stream_id,
    };

    Ok(PluginActivationReply {
        instance,
        disposition: PluginActivationDisposition::Loaded,
    })
}
