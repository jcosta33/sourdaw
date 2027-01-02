use super::super::mapping::result_json;
use super::super::wire::GraphApplyResultPayload;
use crate::commands::graph_refusals::{EngineNotRendering, GraphRefusal};
use crate::state::AppState;
use serde_json::Value;
use std::sync::Mutex;

/// Why a slot could not be filled: the mutex guarding it failed (a transport
/// fault the caller reports as an error), or the constructor refused (a result
/// the caller reports in its own vocabulary).
pub(in crate::commands::graph) enum SlotStartFailure<E> {
    Lock(String),
    Start(E),
}

/// Fill `slot` if it is empty, running `start` with **no lock held**.
///
/// `start` here is `EngineHandle::new`, which spawns a device output stream
/// and waits on it — up to two five-second startup timeouts on a wedged
/// device. A mutex held across that wait parks every other claim on the engine
/// behind it, and the quit cascade claims the engine on the JS thread, where
/// parking also stops the shell's force-exit timer from ever firing: a quit
/// landing inside a slow bootstrap would hang the app for as long as the
/// bootstrap takes. So the lock is taken twice and briefly — once to see
/// whether anything is needed, once to install — and never across the
/// construction.
///
/// The window between the two is why the install re-checks rather than
/// assigning: single-boot is the property that matters, and it must not depend
/// on a caller's own serialization. A value that lost the race is dropped only
/// after the guard is released, because releasing a stream blocks exactly like
/// starting one.
pub(in crate::commands::graph) fn start_into_empty_slot<T, E>(
    slot: &Mutex<Option<T>>,
    start: impl FnOnce() -> Result<T, E>,
) -> Result<(), SlotStartFailure<E>> {
    let lock_failure = |error: std::sync::PoisonError<_>| {
        SlotStartFailure::Lock(format!("Failed to lock: {error}"))
    };

    if slot.lock().map_err(lock_failure)?.is_some() {
        return Ok(());
    }
    let started = start().map_err(SlotStartFailure::Start)?;

    let mut guard = slot.lock().map_err(lock_failure)?;
    if guard.is_some() {
        drop(guard);
        return Ok(());
    }
    *guard = Some(started);
    Ok(())
}

/// Start the live engine if this batch needs it, answering a lock or start
/// refusal exactly as the apply entry reports it. `Err(answer)` is returned
/// unchanged by the caller.
pub(in crate::commands::graph) fn start_engine_if_needed(
    state: &AppState,
    preview_count: usize,
    rolling_aux: bool,
) -> Result<(), Result<Value, GraphRefusal>> {
    start_engine_if_needed_with(state, preview_count, rolling_aux, |options| {
        daw_engine::EngineHandle::open(options).map_err(|error| error.to_string())
    })
}

pub(crate) fn start_engine_if_needed_with<F>(
    state: &AppState,
    preview_count: usize,
    rolling_aux: bool,
    open_engine: F,
) -> Result<(), Result<Value, GraphRefusal>>
where
    F: FnOnce(daw_engine::EngineOpenOptions) -> Result<daw_engine::EngineHandle, String>,
{
    if preview_count == 0 && !rolling_aux {
        let requested_buffer_frames = *state.preferred_buffer_frames.lock().map_err(|error| {
            Err(GraphRefusal::lock_poisoned(
                "preferred_buffer_frames",
                &error,
            ))
        })?;
        let requested_output_device = state
            .preferred_output_device
            .lock()
            .map_err(|error| {
                Err(GraphRefusal::lock_poisoned(
                    "preferred_output_device",
                    &error,
                ))
            })?
            .clone();
        let requested_input_device = state
            .preferred_input_device
            .lock()
            .map_err(|error| {
                Err(GraphRefusal::lock_poisoned(
                    "preferred_input_device",
                    &error,
                ))
            })?
            .clone();
        let preferred_sample_rate = *state.preferred_sample_rate.lock().map_err(|error| {
            Err(GraphRefusal::lock_poisoned(
                "preferred_sample_rate",
                &error,
            ))
        })?;
        if let Err(failure) = start_into_empty_slot(&state.engine, || {
            open_engine(daw_engine::EngineOpenOptions {
                requested_buffer_frames,
                requested_output_device,
                requested_input_device,
                preferred_sample_rate,
            })
        }) {
            return Err(match failure {
                SlotStartFailure::Lock(cause) => Err(GraphRefusal::LockPoisoned {
                    lock: "engine",
                    cause,
                }),
                SlotStartFailure::Start(error) => result_json(&GraphApplyResultPayload::rejected(
                    format!("engine-not-running: {error}"),
                )),
            });
        }
        let fallback_notice = {
            let guard = state
                .engine
                .lock()
                .map_err(|error| Err(GraphRefusal::lock_poisoned("engine", &error)))?;
            guard
                .as_ref()
                .and_then(|engine| engine.output_fallback_notice().cloned())
        };
        if let Some(notice) = fallback_notice {
            *state.output_fallback_notice.lock().map_err(|error| {
                Err(GraphRefusal::lock_poisoned(
                    "output_fallback_notice",
                    &error,
                ))
            })? = Some(notice);
            *state.preferred_output_device.lock().map_err(|error| {
                Err(GraphRefusal::lock_poisoned(
                    "preferred_output_device",
                    &error,
                ))
            })? = None;
        }
    }
    Ok(())
}

/// Refuse a batch whose engine handle exists but is not rendering, owned by a
/// preview or rolling-aux need without a live engine. `Err(answer)` is
/// returned unchanged by the caller.
pub(in crate::commands::graph) fn check_engine_rendering(
    state: &AppState,
    preview_count: usize,
    rolling_aux: bool,
) -> Result<(), Result<Value, GraphRefusal>> {
    // An engine object existing is not the same as it rendering: a stalled
    // render callback leaves this slot filled with a handle nothing is
    // driving, and both the dormant-crumbs attach below and the batch that
    // follows would land on a ring nobody drains. Checked here, before the
    // attach takes the instance's fence and before anything is mapped or
    // pushed, so a stalled engine refuses cleanly with the instance still
    // `Dormant` rather than attaching it to a handle that will never render
    // it. `is_rendering` is the watchdog's own verdict rather than an
    // inference from the last error's *kind* — a `DeviceChanged` reroute or a
    // recovered WASAPI invalidation both leave the callback running, so a
    // batch against either must still be admitted. Locked and dropped in its
    // own scope so the attach below can take its own lock on the engine.
    let engine_guard = match state.engine.lock() {
        Ok(guard) => guard,
        Err(error) => {
            return Err(Err(GraphRefusal::lock_poisoned("engine", &error)));
        }
    };
    if let Some(engine) = engine_guard.as_ref() {
        if !engine.is_rendering() {
            let fault = match engine.output_stream_fault() {
                Some(kind) => format!(" after reporting {kind:?}"),
                None => String::new(),
            };
            return Err(result_json(&GraphApplyResultPayload::rejected(
                EngineNotRendering::StreamStalled { fault }.to_string(),
            )));
        }
    } else if preview_count > 0 {
        return Err(result_json(&GraphApplyResultPayload::rejected(
            "engine-not-running: Grand Boule preview needs its live engine".into(),
        )));
    } else if rolling_aux {
        return Err(result_json(&GraphApplyResultPayload::rejected(
            GraphRefusal::ClapAuxUnavailable.to_string(),
        )));
    }
    // `None` here falls through to the later `engine_guard`, whose
    // "engine was released while this batch was admitted" refusal already
    // covers the process shutting down between locks.
    Ok(())
}
