//! CLAP state save/restore streams and dispatch.

use super::error::ClapError;
#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::observe_vendor_call;
use super::instance::ClapWrapper;
use crate::traits::PluginError;
use clap_sys::stream::clap_istream;
use clap_sys::stream::clap_ostream;
use std::ffi::c_void;
use std::ptr;

// ── Stream helpers for state save/load ──────────────────────────────────

pub(super) unsafe extern "C" fn ostream_write(
    stream: *const clap_ostream,
    buffer: *const c_void,
    size: u64,
) -> i64 {
    // `from_raw_parts` needs a non-null pointer even for an empty slice.
    if size == 0 {
        return 0;
    }
    if buffer.is_null() {
        return -1;
    }
    // SAFETY: the plugin calls `write` only on the stream `get_state` handed to
    // `save`, a live stack `clap_ostream` for the duration of that call.
    let ctx = unsafe { (*stream).ctx } as *mut Vec<u8>;
    // SAFETY: that stream's `ctx` is `get_state`'s stack `buffer`, which outlives
    // `save` and is not otherwise touched while the plugin writes.
    let vec = unsafe { &mut *ctx };
    // SAFETY: CLAP's `write` contract hands `size` readable bytes at `buffer`.
    let slice = unsafe { std::slice::from_raw_parts(buffer as *const u8, size as usize) };
    vec.extend_from_slice(slice);
    size as i64
}

pub(super) unsafe extern "C" fn istream_read(
    stream: *const clap_istream,
    buffer: *mut c_void,
    size: u64,
) -> i64 {
    // `copy_nonoverlapping` needs a non-null destination even for zero bytes.
    if size == 0 {
        return 0;
    }
    if buffer.is_null() {
        return -1;
    }
    // SAFETY: the plugin calls `read` only on the stream `set_state` handed to
    // `load`, a live stack `clap_istream` for the duration of that call.
    let ctx = unsafe { (*stream).ctx } as *mut StreamCursor;
    // SAFETY: that stream's `ctx` is `set_state`'s stack `cursor`, which outlives
    // `load` and is not otherwise touched while the plugin reads.
    let cursor = unsafe { &mut *ctx };
    let remaining = cursor.data.len() - cursor.pos;
    let to_read = (size as usize).min(remaining);
    if to_read == 0 {
        return 0;
    }
    let src = &cursor.data[cursor.pos..cursor.pos + to_read];
    // SAFETY: CLAP's `read` contract hands `size` writable bytes at `buffer`, and
    // `to_read <= size`; `src` is host memory, so the ranges cannot overlap.
    unsafe { ptr::copy_nonoverlapping(src.as_ptr(), buffer as *mut u8, to_read) };
    cursor.pos += to_read;
    to_read as i64
}

pub(super) struct StreamCursor {
    pub(super) data: Vec<u8>,
    pub(super) pos: usize,
}

pub(super) fn state_load_result(plugin_name: &str, loaded: bool) -> Result<(), ClapError> {
    if loaded {
        return Ok(());
    }

    Err(ClapError::StateLoadFailed {
        name: plugin_name.to_string(),
    })
}

impl ClapWrapper {
    /// Whether this instance can actually receive bytes through `clap.state.load`.
    pub(crate) fn supports_state_restore(&self) -> bool {
        #[cfg(feature = "engine-owned-command-fixture")]
        if self.command_fixture.is_some() {
            return true;
        }
        // SAFETY: the extension pointer belongs to this still-live instance.
        !self.plugin.is_null()
            && unsafe { self.state_ext.as_ref() }.is_some_and(|state| state.load.is_some())
    }

    /// Hand the plugin a saved state through `clap.state`'s `load`.
    pub(super) fn load_state(&mut self, state_data: &[u8]) -> Result<(), PluginError> {
        #[cfg(feature = "engine-owned-command-fixture")]
        if let Some(fixture) = self.command_fixture.as_mut() {
            observe_vendor_call(fixture);
            fixture.state = state_data.to_vec();
            return Ok(());
        }

        if self.state_ext.is_null() || self.plugin.is_null() {
            return Ok(());
        }

        // SAFETY: non-null (checked above); `state_ext` is the plugin's own
        // extension struct from load, valid while the instance `self` owns is alive.
        let state = unsafe { &*self.state_ext };
        let load_fn = match state.load {
            Some(f) => f,
            None => return Ok(()),
        };

        let mut cursor = StreamCursor {
            data: state_data.to_vec(),
            pos: 0,
        };

        let istream = clap_istream {
            ctx: &mut cursor as *mut StreamCursor as *mut c_void,
            read: Some(istream_read),
        };

        // SAFETY: the extension's `load`, matched as `Some`, on the live non-null
        // instance; `istream` and the `cursor` its `ctx` names outlive the call.
        let loaded = unsafe { load_fn(self.plugin, &istream) };
        state_load_result(&self.name, loaded)?;
        Ok(())
    }
}
