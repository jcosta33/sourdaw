use super::admission::{
    activation_rate_refusal_reason, activation_refusal_reason, insert_engine_plugin_record,
    HOST_REQUEST_WAKE_INSTALL_TIMEOUT,
};
use super::hosted_recovery::{guard_loading_document, wrap_hosted_runtime};
use super::plugin_error::PluginCommandError;
use super::registry::VettedRegistryEntry;
use crate::host::hosted_reload::HostedPluginDocument;
use crate::host::hosted_reload::HostedReloadReceipt;
use crate::host::native_bridge::HostedPluginSlot;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::state::AppState;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::HostedPluginRuntime;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginParameter;
use std::sync::Arc;
use std::sync::Mutex;

/// What the engine took, for the caller to report.
pub(crate) struct EngineRegistration {
    pub(crate) engine_plugin_id: usize,
    /// The owner the audio thread now reads through, handed back so the caller
    /// can install the host-request wake once the engine lock is gone — see
    /// [`install_host_request_wake`].
    pub(crate) runtime: Arc<SharedHostedPlugin>,
}

/// How a load's visit to the engine ended, carried out of the engine lock's
/// scope before it is acted on.
///
/// Every variant that still owns a runtime exists so that owning it is the
/// caller's problem outside the lock: dropping a runtime destroys the plugin,
/// and parking one takes a second lock. Neither belongs inside the engine's
/// critical section — see the block in [`load_plugin_under_runtime_gate`].
pub(crate) enum EngineHandover {
    Registered(EngineRegistration),
    Refused(Box<RegistrationRefusal>),
    NoEngine(Box<HostedRuntime>),
}

/// A registration the engine would not take.
pub(crate) struct RegistrationRefusal {
    pub(crate) reason: PluginCommandError,
    /// The runtime, handed back so the caller can park the instance again and
    /// retry on the next batch ([`attach_dormant_plugins`]) or drop it clear of
    /// the engine lock ([`load_plugin_under_runtime_gate`]).
    ///
    /// `None` only when the runtime could not be got back at all: see
    /// [`RegistrationRefusal::recovered`].
    pub(crate) runtime: Option<HostedRuntime>,
}

impl RegistrationRefusal {
    /// A refusal that arrived before the runtime moved into the shared owner,
    /// so it never left the caller's hands.
    pub(crate) fn parked(reason: PluginCommandError, runtime: HostedRuntime) -> Box<Self> {
        Box::new(Self {
            reason,
            runtime: Some(runtime),
        })
    }

    /// A refusal that arrived after the move, taking the runtime back out of
    /// the owner.
    ///
    /// The engine holds nothing on either of these paths: the record insert
    /// refuses before any command is pushed and drops the record it was handed,
    /// and a refused `add_hosted_plugin` drops the slot with the command it
    /// could not push. So the owner is sole-held by the time this runs, and the
    /// instance is recoverable rather than spent — the alternative is a device
    /// the renderer still shows whose native instance is gone.
    ///
    /// Sole ownership is proven rather than assumed. A `try_unwrap` that fails
    /// means some other holder is still inside the wrapper — a watcher that
    /// cloned the runtime out of `engine_plugins` while the record was
    /// published — and handing that runtime to a second owner would be the real
    /// defect; the refusal then says the instance is gone, which is at least
    /// true. The owner is retired rather than dropped: dropping this reference
    /// would leave the final drop, and with it the plugin's teardown, to that
    /// other holder's thread, where neither format allows it. Retired, it is
    /// freed by the next sweep, on the shell's UI thread.
    pub(crate) fn recovered(
        reason: PluginCommandError,
        shared: Arc<SharedHostedPlugin>,
        state: &AppState,
    ) -> Box<Self> {
        match Arc::try_unwrap(shared) {
            Ok(owner) => Box::new(Self {
                reason,
                runtime: Some(owner.into_inner()),
            }),
            Err(shared) => {
                shared.retire();
                state.retain_retired_engine_plugin(shared);
                Box::new(Self {
                    reason,
                    runtime: None,
                })
            }
        }
    }
}

/// What the record written for a registered instance says about its plugin.
pub(crate) struct RegisteredPlugin<'a> {
    pub(crate) name: &'a str,
    pub(crate) parameters: &'a [PluginParameter],
    pub(crate) has_gui: bool,
    pub(crate) chain_kind: DeviceKind,
    /// Declared plugin latency read before taking `state.engine`, while the
    /// caller still owned the runtime alone.
    pub(crate) latency_frames: usize,
    pub(crate) load_resolution: &'a VettedRegistryEntry,
    pub(crate) reload_receipt: Option<&'a Arc<Mutex<HostedReloadReceipt>>>,
    pub(crate) loading_document: Option<&'a HostedPluginDocument>,
}

/// Hand one runtime to a running engine: reserve its id, record the instance,
/// and register the slot.
///
/// The one copy of that sequence. A load reaches it with a runtime it has just
/// built ([`load_plugin_under_runtime_gate`]); the engine's first graph batch
/// reaches it with a runtime that has been sitting dormant since a load found
/// no engine ([`attach_dormant_plugins`]). Two copies would let the two paths
/// drift, and the dormant one is exactly the path nobody exercises by hand.
///
/// Takes the runtime by value because registering it moves it into the shared
/// owner the audio thread reads through. Every refusal hands it back — before
/// the move it was never given away, and after the move it is taken back out of
/// an owner nothing else holds (see [`RegistrationRefusal::recovered`]) — so a
/// refused registration costs the caller a retry rather than the instance.
///
/// Called with the engine lock held, and takes `engine_plugins` under it, which
/// is the load path's order and the only order any engine-then-map path here
/// uses. Everything that touches the plugin itself — including reading
/// `latency_samples` — or has to wait on the instance is therefore the caller's
/// responsibility with that lock free: see [`install_host_request_wake`].
pub(crate) fn register_runtime_with_engine(
    engine: &mut daw_engine::EngineHandle,
    state: &AppState,
    instance_id: &str,
    runtime: HostedRuntime,
    plugin: RegisteredPlugin<'_>,
) -> Result<EngineRegistration, Box<RegistrationRefusal>> {
    let RegisteredPlugin {
        name,
        parameters,
        has_gui,
        chain_kind,
        latency_frames,
        load_resolution,
        reload_receipt,
        loading_document,
    } = plugin;
    // The load refuses an unactivated plugin before anything is parked, so
    // reaching this is a runtime that lost its activation after it was built.
    // Kept as a guard because handing one to the engine is unrecoverable: it
    // renders nothing and answers no parameter for the rest of the session.
    if !runtime.is_activated() {
        return Err(RegistrationRefusal::parked(
            activation_refusal_reason(name),
            runtime,
        ));
    }

    // A runtime handed to an engine on another clock renders mistuned and
    // reports a latency off by the ratio: every coefficient and every
    // samples→ms conversion it derives from its activation rate assumes it is
    // the rate its buffers now run at. Parking it here — dormant and degraded
    // rather than wrong — covers both callers of this function: the load path
    // and `attach_under_one_hold`, which is the single reason this guard
    // has one copy rather than two.
    let engine_rate = f64::from(engine.sample_rate());
    let runtime_rate = runtime.activation_sample_rate();
    if runtime_rate != engine_rate {
        return Err(RegistrationRefusal::parked(
            activation_rate_refusal_reason(name, runtime_rate, engine_rate),
            runtime,
        ));
    }

    // The scheduler's effect table is shared with the project's native devices
    // and the crumbs capture slot, so a plugin can be refused by a table this
    // path never populated. Refuse before anything is registered: past this
    // point the id is reserved, the instance is in `engine_plugins` with its
    // GUI and parameters, and the load reports success — while the audio
    // thread's own refusal is a counter it cannot return to the user, leaving a
    // plugin in the rack that passes dry audio forever.
    if let Err(reason) = engine.ensure_effect_table_headroom(1) {
        return Err(RegistrationRefusal::parked(
            PluginCommandError::Engine(reason),
            runtime,
        ));
    }

    let id = engine.reserve_plugin_id();

    // Take the parameter-event queue before the runtime is handed to the audio
    // thread. Held on the record so the drain reaches it without the control
    // seam — see `EnginePluginInstanceData`.
    let parameter_events = AudioPlugin::parameter_event_queue(&runtime);

    let shared_plugin = Arc::new(wrap_hosted_runtime(runtime, reload_receipt.cloned()));
    let current_document = match guard_loading_document(loading_document, state) {
        Ok(current) => current,
        Err(reason) => return Err(RegistrationRefusal::recovered(reason, shared_plugin, state)),
    };

    // The record insert re-decides the session ceiling inside its own critical
    // section — see `insert_engine_plugin_record`. A refusal there leaves
    // nothing behind: the id above is a burned monotonic counter, and no engine
    // command has been pushed yet. The
    // record it could not insert is dropped inside, which is what leaves the
    // owner sole-held for the recovery below.
    if let Err(reason) = insert_engine_plugin_record(
        state,
        instance_id,
        crate::state::EnginePluginInstanceData {
            engine_plugin_id: id,
            runtime: Arc::clone(&shared_plugin),
            name: name.to_string(),
            parameters: parameters.to_vec(),
            has_gui,
            chain_kind,
            parameter_events,
            load_resolution: load_resolution.clone(),
        },
    ) {
        return Err(RegistrationRefusal::recovered(reason, shared_plugin, state));
    }

    // The slot gets a clone rather than the owner itself: a refused push drops
    // the slot it was handed, and with it the last reference, so an owner given
    // away here would take the runtime down with a refusal the caller was about
    // to recover from.
    if let Err(error) = engine.add_hosted_plugin(
        id,
        Box::new(HostedPluginSlot::new(Arc::clone(&shared_plugin))),
    ) {
        // The engine refused the registration (a full effect table, or the
        // ring): unwind the record under a fresh acquisition, same order as
        // every other engine-then-map path, so the map never carries an
        // instance the engine never took. Unwound before the recovery below,
        // because the record holds a reference of its own.
        match state.engine_plugins.lock() {
            Ok(mut engine_plugins) => {
                engine_plugins.remove(instance_id);
            }
            Err(lock_error) => {
                return Err(RegistrationRefusal::recovered(
                    PluginCommandError::poisoned("engine_plugins", &lock_error),
                    shared_plugin,
                    state,
                ));
            }
        }
        return Err(RegistrationRefusal::recovered(
            PluginCommandError::Engine(error),
            shared_plugin,
            state,
        ));
    }

    drop(current_document);
    // Past the registration, using the figure the caller read before taking
    // `state.engine`, and never before registration: the command names an
    // effect id, and the graph refuses one its table does not hold yet. A push
    // that fails leaves the instance registered and sounding — uncompensated
    // until the next latency change, which is a worse mix rather than a broken
    // one, so it is reported and not unwound.
    if let Err(error) = engine.set_effect_latency(id, latency_frames) {
        eprintln!("[Plugin] failed to publish latency for instance {instance_id}: {error}");
    }

    Ok(EngineRegistration {
        engine_plugin_id: id,
        runtime: shared_plugin,
    })
}

/// Mark one registered instance as one whose plugin-initiated asks get carried
/// off the calling thread — the watcher wakes for the `[main-thread]` asks (a
/// state change, a parameter rescan), and the drain thread answers the
/// `[thread-safe]` ones (an editor resize, a flush).
///
/// Engine-owned only, because the watcher reaches an instance through
/// `engine_plugins` alone: one the engine never took is not reachable from
/// there, and the install's re-raise of an ask the plugin made before it would
/// be spent where no watcher visits. So it is installed past every refusal
/// rather than on the runtime before it moved — the wake is a `OnceLock`, first
/// install wins for the instance's whole life, and a refusal hands the runtime
/// back to be parked. The editor asks need no wake: the drain answers them on
/// a dormant or parked instance as well, through its editor window.
///
/// **Called clear of `state.engine`.** Reaching the runtime waits twice: on the
/// instance's non-RT control gate, which an open editor holds across the
/// plugin's own `open_gui`, and then on the RT seam for as long as
/// [`HOST_REQUEST_WAKE_INSTALL_TIMEOUT`]. Under the engine lock either wait
/// would park every graph batch, every transport update and the quit cascade
/// behind a third party's editor code, so both callers install once their engine
/// guard is out of scope — the way `unload_plugin_runtime` keeps its own control
/// visit outside that lock. The single-instance load path installs under its
/// own lifecycle lease; `AttachPass::settle` releases every chunk lease first
/// so one instance's wake wait never blocks another instance's unload, and a
/// wake install racing a concurrent unload is refused cleanly by
/// `SharedHostedPlugin`'s lifecycle gate.
///
/// A wake that could not be installed is reported and nothing else: the
/// registration itself succeeded, and the plugin gets the answer a host with no
/// follow-up gives.
pub(crate) fn install_host_request_wake(instance_id: &str, runtime: &SharedHostedPlugin) {
    let requesting_instance_id = instance_id.to_string();
    if let Err(error) = runtime.with_control(HOST_REQUEST_WAKE_INSTALL_TIMEOUT, |plugin| {
        plugin.set_plugin_host_request_notifier(Box::new(move |request| {
            crate::host::plugin_host_requests::notify_plugin_host_request(
                &requesting_instance_id,
                request,
            );
        }));
        Ok::<_, std::convert::Infallible>(())
    }) {
        eprintln!(
            "[Plugin] instance '{instance_id}' will not carry its own host requests: {error}"
        );
    }
}
