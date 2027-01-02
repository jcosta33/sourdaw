use super::plugin_error::PluginCommandError;
use super::unload::dormant_plugin_runtime;
use crate::host::dormant_attach_wake::RuntimeClone;
use crate::host::native_bridge::PluginControlError;
use crate::host::native_bridge::PluginControlRefusal;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::tail_watcher::next_tail_sequence;
use crate::state::AppState;
use daw_engine::plugin_slot::MidiNoteEvent;
use daw_plugin_host::HostedPluginRuntime;
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;

/// How long reading one instance's tail may wait for the audio thread to
/// release it: the audio thread holds the seam for the length of a block, so
/// this is sized for a block and not for a plugin command of unbounded duration.
pub(crate) const TAIL_READ_TIMEOUT: Duration = Duration::from_millis(50);

/// One instance's processing tail as the plugin reports it now.
///
/// snake_case on the wire, matching `PluginInstance` and the `plugin-tail-changed`
/// payload; mirrored by hand in the frontend as `PluginTailReading`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginTailReading {
    pub instance_id: String,
    /// Frames at the rate the instance was activated with, never converted: both
    /// formats' infinite sentinel would not survive a conversion (see
    /// `PluginInstance::tail_samples`).
    pub tail_samples: u32,
    /// Where this reading falls in the order of every tail the host reported,
    /// the `plugin-tail-changed` events included; see
    /// `host::tail_watcher::next_tail_sequence`.
    pub sequence: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClapAuxOutputOption {
    pub port_id: u32,
    pub name: String,
    pub layout_witness: String,
    pub channel_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3AuxOutputOption {
    pub port_name: String,
    pub layout_witness: String,
    pub channel_count: usize,
}

/// Read cached port declarations from the exact loaded instance. The same
/// activation witness follows an already-active dormant plugin into the engine.
pub fn read_clap_aux_outputs(
    instance_id: &str,
    state: &AppState,
) -> Result<Vec<ClapAuxOutputOption>, String> {
    use daw_plugin_host::traits::AudioPortIdentity;

    let runtime = state
        .engine_plugins
        .lock()
        .map_err(|_| "The native plugin registry is unavailable")?
        .get(instance_id)
        .map(|instance| RuntimeClone::engine_owned(&instance.runtime));
    let runtime = match runtime {
        Some(runtime) => runtime,
        None => dormant_plugin_runtime(state, instance_id)
            .map_err(|error| error.to_string())?
            .ok_or("The CLAP instrument is not loaded")?,
    };
    runtime.try_with_control(Duration::from_millis(20), |plugin| {
        let ports = plugin.audio_ports().map_err(|_| "The loaded plugin audio ports are unavailable")?;
        let outputs: Vec<_> = ports.iter().filter_map(|port| {
            let Ok(AudioPortIdentity::Clap(port_id)) = port.availability else {
                return None;
            };
            if port.direction != daw_plugin_host::traits::AudioPortDirection::Output {
                return None;
            }
            let binding = plugin.resolve_clap_aux_output(port_id)?;
            let channel_count = match port.channels {
                Some(count @ (1 | 2)) => count,
                _ => return None,
            };
            Some(ClapAuxOutputOption {
                port_id,
                name: port.name.clone()?,
                layout_witness: binding.layout.to_string(),
                channel_count,
            })
        }).collect();
        if outputs.is_empty() {
            return Err("No mono or stereo auxiliary output is available on the loaded zero-latency CLAP instrument");
        }
        Ok(outputs)
    }).map_err(|error| error.to_string())
}

/// Read cached routable auxiliary output declarations from the loaded VST3 instrument.
pub fn read_vst3_aux_outputs(
    instance_id: &str,
    state: &AppState,
) -> Result<Vec<Vst3AuxOutputOption>, String> {
    let runtime = state
        .engine_plugins
        .lock()
        .map_err(|_| "The native plugin registry is unavailable")?
        .get(instance_id)
        .map(|instance| RuntimeClone::engine_owned(&instance.runtime));
    let runtime = match runtime {
        Some(runtime) => runtime,
        None => dormant_plugin_runtime(state, instance_id)
            .map_err(|error| error.to_string())?
            .ok_or("The VST3 instrument is not loaded")?,
    };
    runtime
        .try_with_control(Duration::from_millis(20), |plugin| {
            let options = plugin.routable_vst3_aux_outputs();
            if options.is_empty() {
                return Err(
                    "No mono or stereo auxiliary output is available on the loaded zero-latency VST3 instrument",
                );
            }
            Ok(options
                .into_iter()
                .map(|option| Vst3AuxOutputOption {
                    port_name: option.port_name,
                    layout_witness: option.layout_generation.to_string(),
                    channel_count: option.channel_count,
                })
                .collect())
        })
        .map_err(|error| error.to_string())
}

/// Re-read the tail of each named instance from the plugin itself.
///
/// VST3 has no tail-changed notification, so a tail revised after load is only
/// visible to a host that asks; an export asks here when it needs the figure. An
/// unknown instance, or one the control path could not be reached for, is left
/// out of the answer: a fabricated tail would read downstream as a shorter decay.
pub async fn read_plugin_tails(
    instance_ids: Vec<String>,
    state: &AppState,
) -> Result<Vec<PluginTailReading>, String> {
    read_plugin_tails_within(TAIL_READ_TIMEOUT, instance_ids, state)
}

/// `read_plugin_tails` with the per-instance wait as a parameter, so a test that
/// holds the audio seam can give the read a deadline only its own release beats.
pub(crate) fn read_plugin_tails_within(
    timeout: Duration,
    instance_ids: Vec<String>,
    state: &AppState,
) -> Result<Vec<PluginTailReading>, String> {
    // Resolve the runtimes under the map lock and release it before reading:
    // the reads wait on the audio thread and must not park every other reader
    // of this map.
    let runtimes = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .map_err(|e| format!("Failed to lock engine_plugins: {}", e))?;
        instance_ids
            .into_iter()
            .filter_map(|instance_id| {
                let runtime = Arc::clone(&engine_plugins.get(&instance_id)?.runtime);
                Some((instance_id, runtime))
            })
            .collect::<Vec<_>>()
    };
    Ok(read_tails_within(timeout, runtimes))
}

/// The control path being in use is the expected way an instance goes unread
/// during an export: the caller keeps its stored figure and asks again, so it
/// is not a failure to log.
pub(crate) fn is_expected_tail_refusal(
    error: &PluginControlError<std::convert::Infallible>,
) -> bool {
    matches!(
        error,
        PluginControlError::Refused(PluginControlRefusal::GateBusy { .. })
    )
}

pub(crate) fn read_tails_within<Runtime: HostedPluginRuntime>(
    timeout: Duration,
    runtimes: Vec<(String, Arc<SharedHostedPlugin<Runtime>>)>,
) -> Vec<PluginTailReading> {
    runtimes
        .into_iter()
        .filter_map(|(instance_id, runtime)| {
            // The sequence is taken inside the control closure, with the read,
            // so it orders this figure against an event for the same instance.
            let read = runtime.try_with_control(timeout, |plugin| {
                Ok::<_, std::convert::Infallible>((plugin.tail_samples(), next_tail_sequence()))
            });
            match read {
                Ok((tail_samples, sequence)) => Some(PluginTailReading {
                    instance_id,
                    tail_samples,
                    sequence,
                }),
                Err(error) => {
                    if !is_expected_tail_refusal(&error) {
                        eprintln!(
                            "[Plugin] tail read failed for instance {}: {}",
                            instance_id, error
                        );
                    }
                    None
                }
            }
        })
        .collect()
}

// ── Native audio engine ────────────────────────────────────────────────
//
// There is no explicit start command. The engine's recorded bootstrap (#1984)
// is lazy start inside `commands::graph::apply_graph_commands`: the audio
// stream spawns when the first graph batch arrives, and a machine where it
// cannot start rejects that batch with an `engine-not-running:` reason. The
// old `start_native_engine` command was deleted with that decision — it had
// no caller in any shipped build, and a second unconditioned start entry
// point beside the lazy one would be two bootstraps to keep honest.

/// Send a MIDI note event to a native plugin on the audio thread (lock-free).
pub async fn send_plugin_midi(
    engine_plugin_id: usize,
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
    state: &AppState,
) -> Result<(), String> {
    send_note_to_engine_plugin(engine_plugin_id, note, velocity, channel, is_note_on, state)
        .map_err(|error| error.to_string())
}

pub(crate) fn send_note_to_engine_plugin(
    engine_plugin_id: usize,
    note: u8,
    velocity: u8,
    channel: i16,
    is_note_on: bool,
    state: &AppState,
) -> Result<(), PluginCommandError> {
    let mut engine_guard = state
        .engine
        .lock()
        .map_err(PluginCommandError::lock("engine"))?;
    let engine = engine_guard
        .as_mut()
        .ok_or(PluginCommandError::EngineNotRunning)?;

    engine
        .send_midi_note(
            engine_plugin_id,
            MidiNoteEvent {
                note,
                velocity,
                channel,
                is_note_on,
                probability_cutoff: daw_engine::midi_fx::PROBABILITY_CUTOFF_RANGE,
                project_probability_seed: 0,
                clip_id_hash: 0,
                event_id_hash: 0,
                absolute_occurrence_index: 0,
                frame_offset: 0,
                articulation_id: None,
                message: daw_engine::plugin_slot::MidiChannelMessage::Note,
                voice_id: None,
            },
        )
        .map_err(PluginCommandError::Engine)
}

/// Resolve the engine plugin id an instance was registered under.
///
/// Split out because two commands need the same lookup and the same refusal:
/// an instance with no engine-owned runtime has nothing on the audio thread to
/// address, and guessing an id would address whichever plugin happens to hold
/// it.
pub(crate) fn engine_plugin_id_for_instance(
    instance_id: &str,
    state: &AppState,
) -> Result<usize, PluginCommandError> {
    let engine_plugins = state
        .engine_plugins
        .lock()
        .map_err(PluginCommandError::lock("engine_plugins"))?;
    engine_plugins
        .get(instance_id)
        .map(|data| data.engine_plugin_id)
        .ok_or_else(|| PluginCommandError::NoEngineInstance {
            instance_id: instance_id.to_string(),
        })
}
