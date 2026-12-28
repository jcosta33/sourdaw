use super::plugin_error::PluginCommandError;
use super::plugin_types::HostBackend;
use super::registry::{authorize_plugin_file, refuse_if_quarantined, VettedRegistryEntry};
use crate::host::hosted_reload::{
    hosted_document_cut, HostedPluginDocument, HostedVst3Stream, Vst3Baseline,
};
use crate::host::native_bridge::{SharedHostedPlugin, PARAMETER_TEXT_BUDGET};
use crate::host::plugin_host_requests::{
    is_registered_ui_thread, registered_ui_thread, ui_registration_revision,
};
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::plugin_registry_store::PluginRegistryStore;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::call_on_ui_thread;
use crate::host::ui_thread::lend_on_ui_thread;
use crate::host::ui_thread::release_on_ui_thread;
use crate::host::ui_thread::LentRef;
use crate::host::ui_thread::UiThread;
use crate::state::AppState;
use cpal::traits::{DeviceTrait, HostTrait};
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginError;
use daw_plugin_host::ProcessMode;
use daw_plugin_host::Vst3Wrapper;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

// ── Instance lifecycle commands ─────────────────────────────────────────

/// Look a persisted format string up in the host-backend registry.
///
/// The instantiation counterpart of `plugin_scan_worker`'s scan registry, and
/// deliberately a second lookup: scanning a format and hosting it are different
/// capabilities, and a format arrives at the first before the second.
///
/// A recognised format with no backend refuses in the scanner's own words, so
/// the reason a user is given for skipping the file during a scan is the reason
/// they are given for refusing to activate it — see
/// `.agents/decisions/0031-native-plugin-format-strategy.md`. A name that is not
/// a format at all is not something that decision covers, so it says only that.
pub(crate) fn host_backend(format: &str) -> Result<HostBackend, PluginCommandError> {
    let Some(recognised) = PluginFormat::from_wire_name(format) else {
        return Err(PluginCommandError::UnknownFormat {
            format: format.to_string(),
        });
    };

    match recognised {
        PluginFormat::Clap => Ok(HostBackend::Clap),
        PluginFormat::Vst3 => Ok(HostBackend::Vst3),
        unhosted => Err(match unhosted.scan_support() {
            scanner::FormatScanSupport::NoExtractor(refusal) => {
                PluginCommandError::FormatNotHosted(refusal)
            }
            // A format Sourdaw can scan but cannot yet host. None is in that
            // state today; the moment one is, this is the honest thing to say
            // about it, and it is not a sentence ADR 0031 has wording for.
            scanner::FormatScanSupport::Extractor => PluginCommandError::NoHostBackend {
                format: unhosted.wire_name(),
            },
        }),
    }
}

/// Rate assumed when no output device answers at all: 48 kHz, the one rate
/// every plugin and driver understands. Keeps activation meaningful on a
/// machine with no output device rather than failing it.
pub(crate) const FALLBACK_OUTPUT_SAMPLE_RATE_HZ: f64 = 48000.0;

/// The rate the output device runs at by default.
///
/// This IS the activation rate a load reaches for when no engine is running
/// yet: the engine that eventually starts opens the default output device, so
/// a plugin loaded ahead of it activates at the rate that device will run the
/// engine on. Falling back to 48 kHz when no device answers at all keeps a
/// headless machine able to activate a plugin rather than failing every load.
pub(crate) fn default_output_sample_rate() -> f64 {
    cpal::default_host()
        .default_output_device()
        .and_then(|device| device.default_output_config().ok())
        .map(|config| config.sample_rate() as f64)
        .unwrap_or(FALLBACK_OUTPUT_SAMPLE_RATE_HZ)
}

/// The rate to activate a plugin at: the running native engine's own clock, or
/// the default output device's rate when no engine is running yet.
///
/// The plugin processes the native engine's buffers on the engine's clock —
/// never a rate a caller supplies — so this is the only source for it. Without
/// a running engine, the next engine that starts opens the default output
/// device, which is exactly what `default_output_rate` reads.
///
/// The engine rate wins when there is one; `default_output_rate` is called
/// only in its absence, so a running engine never pays for the device query.
pub(crate) fn resolve_activation_sample_rate(
    engine_rate: Option<f64>,
    default_output_rate: impl FnOnce() -> f64,
) -> f64 {
    engine_rate.unwrap_or_else(default_output_rate)
}

/// The rate to activate a plugin at, wired to the live state and device.
///
/// Locks `state.engine` briefly to read its rate, drops the guard, then
/// resolves through [`resolve_activation_sample_rate`]: the lock covers one
/// field read and never spans `default_output_sample_rate`'s blocking device
/// query. `graph::start_into_empty_slot` releases this same lock before the
/// engine's own device wait for the same reason — a mutex held across a
/// device wait parks every other claim on `state.engine` behind it,
/// including the quit cascade's claim on the JS thread, where parking stops
/// the shell's force-exit timer from ever firing.
pub(crate) fn native_activation_sample_rate(state: &AppState) -> Result<f64, PluginCommandError> {
    let engine_rate = {
        let engine_guard = state
            .engine
            .lock()
            .map_err(PluginCommandError::lock("engine"))?;
        engine_guard
            .as_ref()
            .map(|engine| f64::from(engine.sample_rate()))
    };
    Ok(resolve_activation_sample_rate(
        engine_rate,
        default_output_sample_rate,
    ))
}

/// Construct and activate one plugin. The only format-specific step in a load.
///
/// Everything after it — the latency query, the notifier, the engine
/// registration, the instance record — is written against
/// `HostedRuntime` and does not know which format it is holding.
///
/// `mode` is how the instance will be driven: a live load is `Realtime`, and an
/// offline render's own instance is `Offline` (`commands::offline_plugins`).
pub(crate) fn create_hosted_runtime(
    backend: HostBackend,
    path: &str,
    descriptor_id: &str,
    sample_rate: f64,
    mode: ProcessMode,
) -> Result<HostedRuntime, PluginError> {
    match backend {
        HostBackend::Clap => ClapWrapper::new_with_mode(path, descriptor_id, sample_rate, mode)
            .map(HostedRuntime::from)
            .map_err(PluginError::from),
        HostBackend::Vst3 => {
            Vst3Wrapper::new_with_mode(Path::new(path), descriptor_id, sample_rate, mode)
                .map(HostedRuntime::from)
                .map_err(PluginError::from)
        }
    }
}

/// Ask a freshly loaded runtime whether it offers an editor, on the shell's UI
/// thread.
///
/// For VST3 the question is itself an editor call — `createView` is the only
/// "has an editor" query the format defines, so asking it means creating and
/// releasing a real view — and the load asks before any window exists, on the
/// worker that took the load. The ask is carried to the shell's thread exactly
/// like the open it precedes; the worker holds no control gate at this point
/// (the runtime is still unregistered), so the carry closes no cycle. CLAP's
/// answer reads the descriptor's `gui` extension and never reaches the plugin,
/// so the carry is one harmless hop there — uniform rather than format-aware,
/// so the rule stays "every editor call crosses", whatever a format's answer is
/// drawn from.
///
/// Standing alone, like [`insert_engine_plugin_record`], because the load path
/// needs a real plugin library before this point and the thread contract has to
/// stay observable against a plugin that records its caller.
pub(crate) fn editor_support_on_ui_thread<P: AudioPlugin + ?Sized + 'static>(
    windows_host: &dyn PluginWindowHost,
    runtime: &mut P,
) -> Result<bool, PluginCommandError> {
    lend_on_ui_thread(windows_host, runtime, |runtime| runtime.has_gui())
        .map_err(PluginCommandError::UiThread)
}

/// Read a fresh VST3 on the same registered UI visit used for editor support.
/// A missing or different registration uses the existing path; replacement withholds evidence.
pub(crate) fn inspect_fresh_vst3_on_ui_thread(
    windows_host: &dyn PluginWindowHost,
    runtime: &mut HostedRuntime,
    stream: HostedVst3Stream,
    document: &HostedPluginDocument,
    state: &AppState,
) -> Result<
    Option<(
        Vec<daw_plugin_host::PluginParameter>,
        bool,
        Option<Vst3Baseline>,
    )>,
    PluginCommandError,
> {
    let Some(ui) = registered_ui_thread() else {
        return Ok(None);
    };
    if !std::ptr::addr_eq(windows_host as &dyn UiThread, Arc::as_ptr(&ui)) {
        return Ok(None);
    }
    let document_revision = Arc::clone(&state.hosted_document_revision);
    let document_cut = hosted_document_cut(&document_revision);
    let lifecycle_cut = stream.write_fence.lifecycle.quiescent_cut();
    let before = LentRef::new(state);
    let after = LentRef::new(state);
    let document = document.clone();
    lend_on_ui_thread(windows_host, runtime, move |runtime| {
        // SAFETY: the synchronous lend finishes or withdraws before the state borrow ends.
        let current_before = unsafe { before.with(|state| document.is_current(state)) };
        let ui_revision = ui_registration_revision();
        let source_cut = stream.queue.vst3_quiescent_cut();
        let roster_revision = stream.queue.vst3_roster_revision();
        let report_witness = runtime.vst3_controller_report_witness();
        let report_cut = report_witness.as_ref().and_then(|witness| witness.cut());
        let write_cut = stream.write_fence.quiescent_cut();
        let initially_eligible = current_before
            && is_registered_ui_thread(&ui) == Ok(true)
            && !runtime.has_pending_vst3_controller_updates()
            && !runtime.has_pending_vst3_controller_refresh();
        let mut parameters = runtime.get_parameters();
        let started = Instant::now();
        for parameter in &mut parameters {
            if started.elapsed() >= PARAMETER_TEXT_BUDGET {
                break;
            }
            parameter.display_text = runtime.parameter_value_text(parameter.id, parameter.value);
        }
        let has_gui = runtime.has_gui();
        // SAFETY: the same synchronous lend still owns the state borrow.
        let current_after = unsafe { after.with(|state| document.is_current(state)) };
        let baseline = match (
            ui_revision,
            document_cut,
            lifecycle_cut,
            source_cut,
            write_cut,
            roster_revision,
            report_witness,
            report_cut,
        ) {
            (
                Some(ui_revision),
                Some(document_cut),
                Some(lifecycle_cut),
                Some(source_cut),
                Some(write_cut),
                Some(roster_revision),
                Some(report_witness),
                Some(report_cut),
            ) if initially_eligible
                && current_after
                && is_registered_ui_thread(&ui) == Ok(true)
                && ui_registration_revision() == Some(ui_revision)
                && hosted_document_cut(&document_revision) == Some(document_cut)
                && stream.write_fence.lifecycle.quiescent_cut() == Some(lifecycle_cut)
                && !runtime.has_pending_vst3_controller_updates()
                && !runtime.has_pending_vst3_controller_refresh()
                && report_witness.cut() == Some(report_cut)
                && stream.queue.vst3_roster_revision() == Some(roster_revision)
                && stream.queue.vst3_quiescent_cut() == Some(source_cut)
                && stream.write_fence.quiescent_cut() == Some(write_cut)
                && parameters
                    .iter()
                    .all(|parameter| parameter.value.is_finite()) =>
            {
                Some(Vst3Baseline {
                    parameters: parameters.clone(),
                    source_cut,
                    write_cut,
                    lifecycle_cut,
                    document_revision,
                    document_cut,
                    roster_revision,
                    report_cut,
                    report_witness,
                    ui_registration: Arc::downgrade(&ui),
                    ui_revision,
                })
            }
            _ => None,
        };
        (parameters, has_gui, baseline)
    })
    .map(Some)
    .map_err(PluginCommandError::UiThread)
}

/// How a load builds its runtime: [`create_hosted_runtime`] in production, a
/// fixture in a test. `Send + 'static` because it runs on the shell's UI thread,
/// not on the worker that took the load.
pub(crate) trait RuntimeConstructor:
    FnOnce(HostBackend, &str, &str, f64, ProcessMode) -> Result<HostedRuntime, PluginError>
    + Send
    + 'static
{
}

impl<Constructor> RuntimeConstructor for Constructor where
    Constructor: FnOnce(HostBackend, &str, &str, f64, ProcessMode) -> Result<HostedRuntime, PluginError>
        + Send
        + 'static
{
}

/// What [`construct_runtime_on_ui_thread`] checks a vetted entry against
/// immediately before the plugin's code is opened.
pub(crate) struct PreOpenChecks {
    pub(crate) scan_policy: PluginScanPolicy,
    pub(crate) registry_store: Arc<PluginRegistryStore>,
}

/// Build and activate a runtime on the shell's UI thread.
///
/// Both formats bind instantiation to the host's main thread. VST3 runs the
/// module's entry (`bundleEntry`, `InitDll`, `ModuleEntry`), the factory, and
/// the component's and controller's `initialize` and `setActive` there, and a
/// plugin whose module startup builds a Qt application calls a macOS API that
/// asserts it is on the main queue: off it, the whole app dies with
/// `EXC_BREAKPOINT`. CLAP marks `plugin.init` and `activate` `[main-thread]`;
/// only its entry's `init` and the factory's `create_plugin` may run anywhere.
///
/// The worker holds `PLUGIN_RUNTIME_GATE` in read mode and this instance's
/// lifecycle lease across the hop, and that closes no cycle: the gate and the
/// lease are `async` locks the UI thread never waits on — every synchronous
/// path there only `try_read`s the gate (`attach_dormant_plugins`), and the
/// quit cascade takes neither (`shutdown::destroy_live_plugin_instances`). What
/// the UI thread does block on, the engine lock and the stores, the worker does
/// not hold here. The hop's own deadline only bounds the wait for the UI thread
/// to *start*; a module that takes seconds to open is waited out.
///
/// Inside the hop, immediately before the plugin's code is opened, the path is
/// authorized through the scan policy once more and the file fingerprinted
/// once more, and the load is refused unless the path still authorizes to the
/// very path resolution vetted and the file is still the one it vetted.
/// Resolution can wait on a rescan and the hop on the UI thread, and a file
/// replaced in either wait — by a rewrite, or by a symlink to a file outside
/// the policy's roots, which a fingerprint alone follows without noticing —
/// would otherwise be opened on the strength of a check made against its
/// predecessor. What remains is the window between this stat and the loader's
/// own open: CFBundle, `dlopen` and `LoadLibrary` all take a path rather than a
/// descriptor, so no check this side of them can be made against the very file
/// they open.
///
/// The quarantine is consulted there too: a scan can quarantine the binary
/// during either wait, and an offline render rebuilds an instance a live load
/// opened before the quarantine existed.
pub(crate) fn construct_runtime_on_ui_thread<Ui: UiThread + ?Sized>(
    ui: &Ui,
    backend: HostBackend,
    checks: PreOpenChecks,
    vetted: VettedRegistryEntry,
    sample_rate: f64,
    mode: ProcessMode,
    create_runtime: impl RuntimeConstructor,
) -> Result<HostedRuntime, PluginCommandError> {
    call_on_ui_thread(ui, move || {
        let VettedRegistryEntry { entry, fingerprint } = vetted;
        let PreOpenChecks {
            scan_policy,
            registry_store,
        } = checks;
        let authorized =
            match authorize_plugin_file(&scan_policy, Path::new(&entry.path), &entry.format) {
                Ok(authorized) => authorized,
                Err(refusal) => {
                    return Err(PluginCommandError::NotAuthorized {
                        name: entry.name,
                        path: entry.path,
                        refusal,
                    })
                }
            };
        if authorized != Path::new(&entry.path) {
            return Err(PluginCommandError::ResolvesElsewhere {
                name: entry.name,
                path: entry.path,
                resolved: authorized,
            });
        }
        if plugin_file_fingerprint(Path::new(&entry.path), &entry.format) != Some(fingerprint) {
            return Err(PluginCommandError::ChangedBeforeOpen {
                name: entry.name,
                path: entry.path,
            });
        }
        refuse_if_quarantined(&registry_store, &entry.name, Path::new(&entry.path), None)?;
        create_runtime(
            backend,
            &entry.path,
            &entry.descriptor_id,
            sample_rate,
            mode,
        )
        .map_err(PluginCommandError::Runtime)
    })
    .map_err(PluginCommandError::UiThread)?
}

/// Run a runtime's teardown on the shell's UI thread.
///
/// Dropping a runtime is the plugin's own teardown — CLAP `deactivate` and
/// `destroy`, VST3 `setActive(false)`, `terminate` and the module's exit — and
/// both formats bind it to the main thread, as they bind the construction in
/// [`construct_runtime_on_ui_thread`]. A hop that never lands hands the runtime
/// to the retirement vec instead, whose next sweep tries the UI thread again;
/// tearing it down here would be the off-thread call this exists to prevent.
pub(crate) fn tear_down_runtime_on_ui_thread<Ui: UiThread + ?Sized>(
    ui: &Ui,
    state: &AppState,
    runtime: HostedRuntime,
) {
    if let Err((runtime, reason)) = release_on_ui_thread(ui, runtime) {
        eprintln!("[Plugin] teardown deferred to the next sweep: {reason}");
        state.retain_retired_engine_plugin(Arc::new(SharedHostedPlugin::new(runtime)));
    }
}
