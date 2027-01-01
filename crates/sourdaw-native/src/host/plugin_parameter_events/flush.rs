//! Answering CLAP's request_flush for active and inactive plugin instances.

use super::EnginePlugins;
use crate::host::all_engine_runtimes;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_host_requests::{is_registered_ui_thread, registered_ui_thread};
use daw_plugin_host::{signal_pending_parameter_flush, AudioPlugin};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// How long answering one flush may wait for the audio thread to release an
/// instance.
///
/// This is the only wait the flush leg makes — `try_with_control` refuses the
/// control gate rather than queueing on it — and it is a fraction of the two
/// seconds a plugin command allows, because it is sized for the audio thread
/// holding the seam for the length of a block, not for a command of unbounded
/// duration. A visit that could not get in raises the hint again, so the next
/// tick tries and the ask is not lost.
const FLUSH_CONTROL_TIMEOUT: Duration = Duration::from_millis(50);

/// Failed UI hops are throttled by owner, not by a reusable instance id.
pub(super) static INACTIVE_FLUSH_RETRY: Mutex<Vec<(Weak<SharedHostedPlugin>, Instant)>> =
    Mutex::new(Vec::new());
pub(super) static INACTIVE_FLUSH_LAST: Mutex<Option<String>> = Mutex::new(None);
pub(super) const INACTIVE_FLUSH_RETRY_DELAY: Duration = Duration::from_millis(100);
const INACTIVE_FLUSH_HOP_BUDGET: Duration = Duration::from_millis(10);

fn inactive_flush_admitted(runtime: &Arc<SharedHostedPlugin>) -> bool {
    let mut retries = INACTIVE_FLUSH_RETRY
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    retries.retain(|(owner, until)| owner.strong_count() > 0 && *until > Instant::now());
    !retries
        .iter()
        .any(|(owner, _)| owner.ptr_eq(&Arc::downgrade(runtime)))
}

fn clear_inactive_flush_retry(runtime: &Arc<SharedHostedPlugin>) {
    let owner = Arc::downgrade(runtime);
    INACTIVE_FLUSH_RETRY
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .retain(|(candidate, _)| !candidate.ptr_eq(&owner));
}

fn retry_inactive_flush(runtime: &Arc<SharedHostedPlugin>) {
    if runtime.ensure_public_control_allowed().is_err() {
        return;
    }
    let mut retries = INACTIVE_FLUSH_RETRY
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let owner = Arc::downgrade(runtime);
    retries.retain(|(candidate, _)| !candidate.ptr_eq(&owner));
    retries.push((owner, Instant::now() + INACTIVE_FLUSH_RETRY_DELAY));
    signal_pending_parameter_flush();
}

enum InactiveFlushResult {
    Answered,
    Retry,
    Rescan,
    Replaced,
    Stale,
}

/// Visit active runtimes directly and carry one inactive CLAP flush to the UI.
pub(super) fn flush_pending_parameters(engine_plugins: &EnginePlugins) -> bool {
    let mut answered = false;
    let mut inactive = Vec::new();
    for (instance_id, runtime) in all_engine_runtimes(engine_plugins, "parameter flush") {
        let visit = match runtime.try_control_visit() {
            Ok(visit) => visit,
            Err(error) => {
                retry_unanswered_flush(&runtime, &instance_id, &error);
                continue;
            }
        };
        let pending = visit.with_seam(FLUSH_CONTROL_TIMEOUT, |plugin| {
            if plugin.has_inactive_parameter_flush() {
                return Ok::<_, std::convert::Infallible>(true);
            }
            plugin.flush_parameters_off_audio_thread();
            Ok(false)
        });
        match pending {
            Ok(true) => inactive.push((instance_id.clone(), Arc::clone(&runtime))),
            Ok(false) => {
                clear_inactive_flush_retry(&runtime);
                answered = true;
            }
            Err(error) => retry_unanswered_flush(&runtime, &instance_id, &error),
        }
    }
    if inactive.is_empty() {
        return answered;
    }
    inactive.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    let pending_count = inactive.len();
    let admitted: Vec<_> = inactive
        .into_iter()
        .filter(|(_, runtime)| inactive_flush_admitted(runtime))
        .collect();
    if admitted.is_empty() {
        signal_pending_parameter_flush();
        return answered;
    }
    if pending_count > 1 {
        signal_pending_parameter_flush();
    }
    let mut last = INACTIVE_FLUSH_LAST
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let index = last
        .as_ref()
        .and_then(|last| admitted.iter().position(|(id, _)| id > last))
        .unwrap_or(0);
    let (instance_id, runtime) = &admitted[index];
    *last = Some(instance_id.clone());
    drop(last);
    let visit = match runtime.try_control_visit() {
        Ok(visit) => visit,
        Err(error) => {
            retry_unanswered_flush(runtime, instance_id, &error);
            return answered;
        }
    };
    let Some(ui) = registered_ui_thread() else {
        retry_inactive_flush(runtime);
        return answered;
    };
    let expected_ui = Arc::clone(&ui);
    let owner = Arc::clone(runtime);
    let instances = Arc::clone(engine_plugins);
    let id = instance_id.clone();
    let reached = visit.on_ui_thread_within(
        ui.as_ref(),
        INACTIVE_FLUSH_HOP_BUDGET,
        INACTIVE_FLUSH_HOP_BUDGET,
        move |plugin| {
            if !matches!(is_registered_ui_thread(&expected_ui), Ok(true)) {
                return InactiveFlushResult::Retry;
            }
            match instances.try_lock() {
                Ok(instances) => match instances.get(&id) {
                    Some(entry) if Arc::ptr_eq(&entry.runtime, &owner) => {}
                    Some(_) => return InactiveFlushResult::Replaced,
                    None => return InactiveFlushResult::Stale,
                },
                Err(_) => return InactiveFlushResult::Retry,
            }
            if owner.ensure_public_control_allowed().is_err() {
                return InactiveFlushResult::Stale;
            }
            if !plugin.has_inactive_parameter_flush() {
                return InactiveFlushResult::Rescan;
            }
            plugin.flush_inactive_parameters_on_main_thread();
            InactiveFlushResult::Answered
        },
    );
    match reached {
        Ok(InactiveFlushResult::Answered) => {
            clear_inactive_flush_retry(runtime);
            answered = true;
        }
        Ok(InactiveFlushResult::Stale) => {}
        Ok(InactiveFlushResult::Rescan | InactiveFlushResult::Replaced) => {
            signal_pending_parameter_flush()
        }
        Ok(InactiveFlushResult::Retry) | Err(_) => retry_inactive_flush(runtime),
    }
    answered
}

/// Raise the hint again for an instance the flush could not reach.
///
/// Only for one still accepting public control. That is the difference between a
/// control path busy right now — the audio thread is inside a block, and the next
/// tick finds it free — and an instance unloading or retired, which would refuse
/// every retry and turn the hint into a tick-forever spin.
fn retry_unanswered_flush(
    runtime: &SharedHostedPlugin,
    instance_id: &str,
    error: &dyn std::fmt::Display,
) {
    if runtime.ensure_public_control_allowed().is_err() {
        return;
    }

    eprintln!(
        "[Plugin] parameter flush could not reach instance {}, retrying: {}",
        instance_id, error
    );
    signal_pending_parameter_flush();
}
