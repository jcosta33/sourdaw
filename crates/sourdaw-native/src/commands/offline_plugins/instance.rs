use super::errors::{OfflinePluginRefusal, OfflineRenderError};
use super::notes::{offline_note_store, ScheduledNoteEvents};
use super::registry::InFlightRender;
use super::seams::{construct_unless_cancelled, OfflinePluginSeams, OFFLINE_CONTROL_TIMEOUT};
use crate::commands::graph::BoundHostedInstance;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::plugins::{
    activation_refusal_reason, construct_runtime_on_ui_thread, hold_plugin_runtime_gate,
    host_backend, PreOpenChecks, VettedRegistryEntry,
};
use crate::host::native_bridge::{HostedPluginSlot, SharedHostedPlugin};
use crate::host::ui_thread::{release_on_ui_thread, UiThread};
use crate::state::{retain_retired_engine_plugin_in, AppState};
use daw_engine::offline::OfflineRenderer;
use daw_engine::pdc::CompensationDelay;
use daw_engine::scheduler::{GraphCommand, HOSTED_PLUGIN_RESERVE};
use daw_plugin_host::{AudioPlugin, HostedPluginRuntime, HostedRuntime, ProcessMode};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// One offline instance: the runtime owner the render's slot shares, under the
/// live instance's engine plugin id.
pub(crate) struct OfflinePluginInstance {
    bound: BoundHostedInstance,
    runtime: Arc<SharedHostedPlugin>,
    latency_frames: usize,
}

/// Every offline instance one render built, released on drop.
///
/// The renderer that processed them must already be gone when this drops —
/// [`super::super::graph`]'s render builds and drops it inside a call this value
/// outlives — so the reference held here is the last one, and its drop is the
/// plugin's teardown. That drop runs on the UI thread, or the runtime goes to
/// the retirement vec for the next sweep, exactly as
/// `plugins::tear_down_runtime_on_ui_thread` hands a runtime over: never here.
pub(crate) struct OfflinePluginInstances {
    instances: Vec<OfflinePluginInstance>,
    ui: Arc<dyn UiThread>,
    retired_engine_plugins: Arc<Mutex<Vec<Arc<SharedHostedPlugin>>>>,
}

impl OfflinePluginInstances {
    pub(crate) fn resolve_clap_detector(
        &self,
        effect_id: usize,
        port_id: u32,
    ) -> Option<daw_plugin_host::traits::ClapDetectorBinding> {
        let instance = self
            .instances
            .iter()
            .find(|instance| instance.bound.engine_plugin_id == effect_id)?;
        instance
            .runtime
            .try_with_control(Duration::from_millis(20), |plugin| {
                Ok::<_, std::convert::Infallible>(plugin.resolve_clap_detector_input(port_id))
            })
            .ok()
            .flatten()
    }

    pub(crate) fn prepare_vst3_detector(
        &self,
        effect_id: usize,
        descriptor_id: &str,
        port_name: &str,
    ) -> Result<daw_engine::timeline::DetectorPort, GraphRefusal> {
        let instance = self
            .instances
            .iter()
            .find(|instance| instance.bound.engine_plugin_id == effect_id)
            .ok_or(GraphRefusal::DetectorOfflinePort)?;
        let visit = instance
            .runtime
            .control_visit()
            .map_err(|_| GraphRefusal::DetectorUnavailable)?;
        let descriptor_id = descriptor_id.to_owned();
        let port_name = port_name.to_owned();
        let identity = visit
            .on_ui_thread_within(
                self.ui.as_ref(),
                OFFLINE_CONTROL_TIMEOUT,
                OFFLINE_CONTROL_TIMEOUT,
                move |plugin| {
                    if plugin.vst3_descriptor_id() != Some(descriptor_id.as_str()) {
                        return Err(GraphRefusal::DetectorStale);
                    }
                    let identity = plugin
                        .resolve_vst3_detector_input_by_name(&port_name)
                        .ok_or(GraphRefusal::DetectorPort)?;
                    let prepared = plugin
                        .prepare_vst3_detector_input(identity)
                        .map_err(|error| GraphRefusal::DetectorVst3Setup(error.to_string()))?
                        .ok_or(GraphRefusal::DetectorPort)?;
                    if !plugin.has_vst3_detector_input(prepared.identity()) {
                        return Err(GraphRefusal::DetectorStale);
                    }
                    Ok(prepared.identity())
                },
            )
            .map_err(|_| GraphRefusal::DetectorUnavailable)??;
        Ok(daw_engine::timeline::DetectorPort::Vst3 {
            token: identity.token(),
        })
    }

    /// Register every instance in `renderer` ahead of the mapped batch: the
    /// slot, then the instance's own latency, so the graph compensates every
    /// route it sits on from the first block.
    ///
    /// Each instance's note store is sized from the events the batch schedules
    /// at it (`scheduled`), so a part longer than the live reserve prints whole.
    pub(crate) fn register(
        &self,
        renderer: &mut OfflineRenderer,
        scheduled: &ScheduledNoteEvents,
    ) -> Result<(), OfflineRenderError> {
        for instance in &self.instances {
            let id = instance.bound.engine_plugin_id;
            let events = scheduled.get(&id).copied().unwrap_or(0);
            renderer
                .push(GraphCommand::AddHostedPlugin(
                    id,
                    Box::new(HostedPluginSlot::new(Arc::clone(&instance.runtime))),
                    offline_note_store(events),
                ))
                .map_err(OfflineRenderError::Command)?;
            renderer
                .push(GraphCommand::SetEffectLatency {
                    effect_id: id,
                    latency_frames: instance.latency_frames,
                    dry_delay: CompensationDelay::for_latency(instance.latency_frames),
                })
                .map_err(OfflineRenderError::Command)?;
        }
        Ok(())
    }

    /// Commands [`Self::register`] pushes, for sizing the renderer's ring.
    pub(crate) fn command_count(&self) -> usize {
        self.instances.len() * 2
    }

    /// Leave every instance's processing state. Called by the render thread
    /// after the render's last block, cancelled or not — through
    /// [`leaves_processing_on_drop`], so no way out of the block loop skips it.
    pub(crate) fn leave_processing(&self) {
        for instance in &self.instances {
            instance.runtime.leave_processing_after_last_block();
        }
    }

    /// Refuse a print in which any instance missed a block or failed one.
    ///
    /// A block the slot could not serve passed through dry; a block the plugin
    /// was served but answered with a process failure (CLAP's
    /// `CLAP_PROCESS_ERROR`, a VST3 `process` that did not return `kResultOk`)
    /// was passed through dry or silenced by its wrapper; and a block handed to
    /// a plugin that refused to start processing (CLAP `start_processing`, VST3
    /// `setProcessing(true)`) was passed through untouched. Either way the print
    /// has a hole in it and is not the project. Called after the last block,
    /// once the render thread has left every instance's processing state, so
    /// the control-path read of the wrapper's failure latch sees every block.
    pub(crate) fn ensure_every_block_processed(&self) -> Result<(), OfflineRenderError> {
        for instance in &self.instances {
            let missed = instance.runtime.unserved_blocks();
            if missed > 0 {
                return Err(refusal(
                    &instance.bound,
                    OfflinePluginRefusal::Unserved { missed },
                ));
            }
            let (failed, never_processing) = instance
                .runtime
                .with_control(OFFLINE_CONTROL_TIMEOUT, |plugin| {
                    Ok::<_, std::convert::Infallible>((
                        plugin.has_failed_a_process_call(),
                        plugin.has_passed_a_block_unprocessed(),
                    ))
                })
                .map_err(|reason| {
                    refusal(
                        &instance.bound,
                        OfflinePluginRefusal::ProcessingUnreadable(reason.into_refusal()),
                    )
                })?;
            if failed {
                return Err(refusal(&instance.bound, OfflinePluginRefusal::FailedABlock));
            }
            if never_processing {
                return Err(refusal(
                    &instance.bound,
                    OfflinePluginRefusal::NeverStartedProcessing,
                ));
            }
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn runtimes(&self) -> Vec<Arc<SharedHostedPlugin>> {
        self.instances
            .iter()
            .map(|instance| Arc::clone(&instance.runtime))
            .collect()
    }
}

impl Drop for OfflinePluginInstances {
    fn drop(&mut self) {
        for instance in self.instances.drain(..) {
            if let Err((runtime, reason)) = release_on_ui_thread(self.ui.as_ref(), instance.runtime)
            {
                eprintln!(
                    "[Plugin] offline instance of '{}' teardown deferred to the next sweep: \
                     {reason}",
                    instance.bound.plugin_name
                );
                retain_retired_engine_plugin_in(&self.retired_engine_plugins, runtime);
            }
        }
    }
}

/// One live engine record as the render read it: the runtime and the load it
/// was vetted from, taken together under one `engine_plugins` lock.
pub(crate) struct LiveRecord {
    instance_id: String,
    runtime: Arc<SharedHostedPlugin>,
    load_resolution: VettedRegistryEntry,
}

/// Take every bound instance's live record under one lock, refusing by name an
/// instance whose record is gone, or no longer holds the very runtime the batch
/// was mapped against — an unload and a reload under the same id can land
/// between the mapping and this read, and could be another plugin, another
/// file under the same plugin name, or an instrument. The runtime is the load's
/// identity: an engine plugin id restarts with the engine, so a replacement can
/// reuse the mapped one, and the same runtime re-attached under a new id is
/// still the plugin the batch was mapped against. The render registers its
/// offline instance under the mapped id either way.
pub(crate) fn live_records(
    bound: &[BoundHostedInstance],
    state: &AppState,
) -> Result<Vec<LiveRecord>, OfflineRenderError> {
    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(OfflineRenderError::lock("engine plugins"))?;
    bound
        .iter()
        .map(|instance| {
            let Some(record) = engine_plugins.get(&instance.instance_id) else {
                return Err(refusal(instance, OfflinePluginRefusal::Unloaded));
            };
            let mapped_against =
                std::ptr::eq(Arc::as_ptr(&record.runtime), instance.live_runtime.as_ptr());
            if !mapped_against {
                return Err(refusal(instance, OfflinePluginRefusal::Replaced));
            }
            Ok(LiveRecord {
                instance_id: instance.instance_id.clone(),
                runtime: Arc::clone(&record.runtime),
                load_resolution: record.load_resolution.clone(),
            })
        })
        .collect()
}

/// Give back the render's reference to a live runtime once its state is read.
///
/// The reference is dropped under the `engine_plugins` lock while the record
/// still holds the same runtime, so it cannot be the final one. A runtime its
/// record no longer holds may be the last reference, and a plugin's teardown
/// must not run on this worker: it goes to the retirement vec for the sweep.
pub(crate) fn return_live_runtime(
    instance_id: &str,
    runtime: Arc<SharedHostedPlugin>,
    state: &AppState,
) {
    let engine_plugins = match state.engine_plugins.lock() {
        Ok(engine_plugins) => engine_plugins,
        Err(poisoned) => poisoned.into_inner(),
    };
    let still_recorded = engine_plugins
        .get(instance_id)
        .is_some_and(|record| Arc::ptr_eq(&record.runtime, &runtime));
    if still_recorded {
        drop(runtime);
        return;
    }
    drop(engine_plugins);
    state.retain_retired_engine_plugin(runtime);
}

/// Read one live runtime's state for `instance`, refusing by name.
pub(crate) fn capture_live_state(
    instance: &BoundHostedInstance,
    runtime: &SharedHostedPlugin,
    state: &AppState,
    seams: &OfflinePluginSeams,
    render: &InFlightRender,
) -> Result<Vec<u8>, OfflineRenderError> {
    if runtime.has_pending_parameter_writes() {
        return Err(refusal_unless_cancelled(
            render,
            instance,
            OfflinePluginRefusal::PendingParameterWrites,
        ));
    }
    (seams.capture_state)(runtime, state, render.control()).map_err(|reason| {
        refusal_unless_cancelled(
            render,
            instance,
            OfflinePluginRefusal::StateUnreadable(reason),
        )
    })
}

/// The refusal for one instance, or the cancelled refusal when the render was
/// cancelled: a cancel is never reported as a plugin's failure.
pub(crate) fn refusal_unless_cancelled(
    render: &InFlightRender,
    bound: &BoundHostedInstance,
    reason: OfflinePluginRefusal,
) -> OfflineRenderError {
    if render.control().is_cancelled() {
        return render.cancelled();
    }
    refusal(bound, reason)
}

/// Leaves every offline instance's processing state when dropped; see
/// [`leaves_processing_on_drop`]. A drop runs once, so
/// the state is left exactly once.
pub(crate) struct LeavesProcessing<'plugins>(Option<&'plugins OfflinePluginInstances>);

/// Taken by the render thread before the first block: its drop leaves every
/// instance's processing state on that thread, however the render ends — the
/// last block, a cancel, a `?` or a panic unwinding through it.
pub(crate) fn leaves_processing_on_drop<'plugins>(
    plugins: Option<&'plugins OfflinePluginInstances>,
) -> LeavesProcessing<'plugins> {
    LeavesProcessing(plugins)
}

impl Drop for LeavesProcessing<'_> {
    fn drop(&mut self) {
        if let Some(plugins) = self.0 {
            plugins.leave_processing();
        }
    }
}

/// The refusal for one instance, by device and plugin.
pub(crate) fn refusal(
    bound: &BoundHostedInstance,
    refusal: OfflinePluginRefusal,
) -> OfflineRenderError {
    OfflineRenderError::Plugin {
        device_id: bound.device_id.clone(),
        plugin_name: bound.plugin_name.clone(),
        refusal: Box::new(refusal),
    }
}

/// Build an offline instance of every bound effect or instrument, at `sample_rate`, with the
/// live instance's state restored on it.
///
/// Every live state is captured first, at render start, so the print is one
/// moment of the session rather than a smear across the constructions. A
/// refusal partway releases whatever was already built. So does a cancel of
/// `render`, read before each state read, before each construction and again
/// once the runtime gate is taken, and before each restore: a render cancelled
/// at quit reads and builds nothing more on the thread waiting for it to end.
/// A cancel also ends a state read waiting on a held control gate — which, left
/// uncancelled, waits the live instance's own gate deadline and gives the same
/// unresponsive verdict as a state save — and is read
/// again on the UI thread, immediately before the plugin's code is opened: a
/// construction posted before the cancel and run after it opens nothing. The
/// restore into the fresh instance waits on no gate — nothing else holds it —
/// so it has no wait to cut short.
pub(crate) async fn build_offline_instances(
    bound: &[BoundHostedInstance],
    sample_rate: f64,
    state: &AppState,
    ui: Arc<dyn UiThread>,
    seams: &OfflinePluginSeams,
    render: &InFlightRender,
) -> Result<OfflinePluginInstances, OfflineRenderError> {
    let mut built = OfflinePluginInstances {
        instances: Vec::with_capacity(bound.len()),
        ui: Arc::clone(&ui),
        retired_engine_plugins: Arc::clone(&state.retired_engine_plugins),
    };
    if bound.is_empty() {
        return Ok(built);
    }
    // The offline effect table reserves the hosted instances a session may
    // hold; a render binding more than that would be refused by the table.
    if bound.len() > HOSTED_PLUGIN_RESERVE {
        return Err(OfflineRenderError::TooManyPlugins { count: bound.len() });
    }

    // Every state is captured before anything is constructed, each from the
    // runtime its load came with. Every live reference is given back, the ones
    // after a refusal included.
    let mut records = live_records(bound, state)?.into_iter();
    let mut captured = Vec::with_capacity(bound.len());
    let mut refused = None;
    for (instance, record) in bound.iter().zip(records.by_ref()) {
        if render.control().is_cancelled() {
            return_live_runtime(&record.instance_id, record.runtime, state);
            refused = Some(render.cancelled());
            break;
        }
        let chunk = capture_live_state(instance, &record.runtime, state, seams, render);
        return_live_runtime(&record.instance_id, record.runtime, state);
        match chunk {
            Ok(chunk) => captured.push((chunk, record.load_resolution)),
            Err(reason) => {
                refused = Some(reason);
                break;
            }
        }
    }
    for record in records {
        return_live_runtime(&record.instance_id, record.runtime, state);
    }
    if let Some(reason) = refused {
        return Err(reason);
    }

    for (instance, (chunk, vetted)) in bound.iter().zip(captured) {
        if render.control().is_cancelled() {
            return Err(render.cancelled());
        }
        let backend = host_backend(&vetted.entry.format)
            .map_err(|reason| refusal(instance, OfflinePluginRefusal::Load(reason)))?;
        // The gate spans this instance's vet and construction only: released
        // here, before the state restore and before any refusal tears down the
        // instances already built — the order a load's refusal keeps.
        #[cfg(test)]
        if let Some(before_runtime_gate) = &seams.before_runtime_gate {
            before_runtime_gate();
        }
        let runtime = {
            let _runtime_gate = hold_plugin_runtime_gate().await;
            // A cancel can land while the build waits its turn at the gate.
            if render.control().is_cancelled() {
                return Err(render.cancelled());
            }
            construct_runtime_on_ui_thread(
                ui.as_ref(),
                backend,
                PreOpenChecks {
                    scan_policy: seams.scan_policy.clone(),
                    registry_store: Arc::clone(&state.plugin_registry_store),
                },
                vetted,
                sample_rate,
                ProcessMode::Offline,
                construct_unless_cancelled(seams.construct, render.shared_control()),
            )
        };
        let runtime = match runtime {
            Err(_) if render.control().is_cancelled() => return Err(render.cancelled()),
            runtime => {
                runtime.map_err(|reason| refusal(instance, OfflinePluginRefusal::Load(reason)))?
            }
        };
        let activated = runtime.is_activated();
        let shared = Arc::new(SharedHostedPlugin::new(runtime));
        built.instances.push(OfflinePluginInstance {
            bound: instance.clone(),
            runtime: Arc::clone(&shared),
            latency_frames: 0,
        });
        // A runtime built just before the cancel is in `built` already, so
        // this refusal releases it on the UI thread like any other.
        if render.control().is_cancelled() {
            return Err(render.cancelled());
        }
        if !activated {
            return Err(refusal(
                instance,
                OfflinePluginRefusal::Load(activation_refusal_reason(&instance.plugin_name)),
            ));
        }
        #[cfg(test)]
        if let Some(before_restore) = &seams.before_restore {
            before_restore();
        }
        if render.control().is_cancelled() {
            return Err(render.cancelled());
        }
        let (latency_frames, re_read_due) = shared
            .with_control(OFFLINE_CONTROL_TIMEOUT, |plugin| {
                Ok::<_, std::convert::Infallible>(AudioPlugin::set_state(plugin, &chunk).map(
                    |()| {
                        (
                            <HostedRuntime as HostedPluginRuntime>::latency_samples(plugin)
                                as usize,
                            plugin.controller_re_read_pending(),
                        )
                    },
                ))
            })
            .map_err(|reason| {
                refusal_unless_cancelled(
                    render,
                    instance,
                    OfflinePluginRefusal::Control(reason.into_refusal()),
                )
            })?
            .map_err(|reason| {
                refusal_unless_cancelled(
                    render,
                    instance,
                    OfflinePluginRefusal::StateNotRestored(reason),
                )
            })?;
        if let Some(last) = built.instances.last_mut() {
            last.latency_frames = latency_frames;
        }
        // A restore may change which controller drives which parameter, and
        // nothing else visits an offline instance. The hop's deadline withdraws
        // a call the UI thread has not started, so it never lands mid-export.
        if re_read_due {
            #[cfg(test)]
            if let Some(before_re_read) = &seams.before_re_read {
                before_re_read();
            }
            if render.control().is_cancelled() {
                return Err(render.cancelled());
            }
            let re_read = shared
                .control_visit()
                .map_err(|refusal| refusal.to_string())
                .and_then(|visit| {
                    visit
                        .on_ui_thread_within(
                            ui.as_ref(),
                            OFFLINE_CONTROL_TIMEOUT,
                            OFFLINE_CONTROL_TIMEOUT,
                            |plugin| plugin.re_read_controller(),
                        )
                        .map_err(|reason| reason.to_string())
                });
            if let Err(reason) = re_read {
                eprintln!(
                    "[Plugin] offline instance {} ('{}') keeps the controller answers it was \
                     built with: {reason}",
                    instance.instance_id, instance.plugin_name
                );
            }
        }
    }
    #[cfg(test)]
    if let Some(after_build) = &seams.after_build {
        after_build(&built.runtimes());
    }
    Ok(built)
}
