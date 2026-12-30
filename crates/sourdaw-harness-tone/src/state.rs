use crate::instance::Instance;
use crate::plugin::instance_from_plugin;
use crate::tone::{LEVEL_MAX, LEVEL_MIN};
use clap_sys::events::{clap_event_transport, CLAP_TRANSPORT_IS_PLAYING};
use clap_sys::ext::state::clap_plugin_state;
use clap_sys::plugin::clap_plugin;
use clap_sys::stream::{clap_istream, clap_ostream};
use std::ffi::c_void;
use std::sync::atomic::Ordering;

const MAGIC: &[u8; 4] = b"SDTS";
const VERSION: u8 = 1;
const CHUNK_BYTES: usize = 14;
const ABSENT: u8 = 1;
const STOPPED: u8 = 2;
const PLAYING: u8 = 4;
const VALID_OBSERVATIONS: u8 = ABSENT | STOPPED | PLAYING;

pub(crate) static STATE: clap_plugin_state = clap_plugin_state {
    save: Some(save),
    load: Some(load),
};

/// # Safety
/// A non-null transport points to a live event for this process call.
pub(crate) unsafe fn observe_transport(
    instance: &Instance,
    transport: *const clap_event_transport,
) {
    let Some(observations) = &instance.transport_observations else {
        return;
    };
    let observed = if transport.is_null() {
        ABSENT
    } else {
        // SAFETY: the non-null event is live for this call.
        let flags = unsafe { (*transport).flags };
        if flags & CLAP_TRANSPORT_IS_PLAYING != 0 {
            PLAYING
        } else {
            STOPPED
        }
    };
    observations.fetch_or(observed, Ordering::Relaxed);
}

fn encode(instance: &Instance) -> Option<[u8; CHUNK_BYTES]> {
    let observations = instance.transport_observations.as_ref()?;
    let level = instance.tone.level();
    if !level.is_finite() || !(LEVEL_MIN..=LEVEL_MAX).contains(&level) {
        return None;
    }
    let mut chunk = [0; CHUNK_BYTES];
    chunk[..4].copy_from_slice(MAGIC);
    chunk[4] = VERSION;
    chunk[5..13].copy_from_slice(&level.to_le_bytes());
    chunk[13] = observations.load(Ordering::Relaxed);
    Some(chunk)
}

fn decode(chunk: &[u8; CHUNK_BYTES]) -> Option<f64> {
    if &chunk[..4] != MAGIC || chunk[4] != VERSION || chunk[13] & !VALID_OBSERVATIONS != 0 {
        return None;
    }
    let level = f64::from_le_bytes(chunk[5..13].try_into().ok()?);
    if !level.is_finite() || !(LEVEL_MIN..=LEVEL_MAX).contains(&level) {
        return None;
    }
    Some(level)
}

unsafe extern "C" fn save(plugin: *const clap_plugin, stream: *const clap_ostream) -> bool {
    if stream.is_null() {
        return false;
    }
    // SAFETY: the host supplies the live instance and stream for this callback.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return false;
    };
    // SAFETY: the stream is live for this call.
    let Some(write) = (unsafe { (*stream).write }) else {
        return false;
    };
    let Some(chunk) = encode(instance) else {
        return false;
    };

    let mut written = 0;
    while written < chunk.len() {
        let remaining = &chunk[written..];
        // SAFETY: the remaining bytes are readable throughout the stream callback.
        let count = unsafe {
            write(
                stream,
                remaining.as_ptr().cast::<c_void>(),
                remaining.len() as u64,
            )
        };
        if count <= 0 || count as u64 > remaining.len() as u64 {
            return false;
        }
        written += count as usize;
    }
    true
}

unsafe extern "C" fn load(plugin: *const clap_plugin, stream: *const clap_istream) -> bool {
    if stream.is_null() {
        return false;
    }
    // SAFETY: the host supplies the live instance and stream for this callback.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return false;
    };
    if instance.transport_observations.is_none() {
        return false;
    }
    // SAFETY: the stream is live for this call.
    let Some(read) = (unsafe { (*stream).read }) else {
        return false;
    };

    let mut chunk = [0; CHUNK_BYTES];
    let mut filled = 0;
    while filled < chunk.len() {
        let remaining = &mut chunk[filled..];
        // SAFETY: the remaining bytes are writable throughout the stream callback.
        let count = unsafe {
            read(
                stream,
                remaining.as_mut_ptr().cast::<c_void>(),
                remaining.len() as u64,
            )
        };
        if count <= 0 || count as u64 > remaining.len() as u64 {
            return false;
        }
        filled += count as usize;
    }
    let mut trailing = 0u8;
    // SAFETY: the single trailing-byte buffer is writable for the callback.
    if unsafe { read(stream, (&mut trailing as *mut u8).cast::<c_void>(), 1) } != 0 {
        return false;
    }
    let Some(level) = decode(&chunk) else {
        return false;
    };

    // Transport observations belong to this instance's history, never the loaded chunk.
    instance.tone.set_level(level);
    true
}

#[cfg(test)]
mod tests;
