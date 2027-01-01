//! The host-owned in-memory `IBStream` used for state transfer.

use super::*;

// ---------------------------------------------------------------------------
// Control-side stream
// ---------------------------------------------------------------------------

/// An `IBStream` over an in-memory buffer, for reading and writing plugin state.
///
/// Control path only — state transfer never happens on the audio thread — so a
/// mutex here costs nothing and removes every question about which thread the
/// plugin calls back from.
///
/// Every argument these methods take is a plugin's, arriving across the COM
/// boundary where a Rust panic is undefined behaviour rather than an unwind. So
/// no method here indexes, adds or allocates on an unchecked plugin-supplied
/// value: an out-of-range position reads nothing, and an impossible length is
/// refused with a result code the plugin is required to handle.
#[derive(Default)]
pub struct HostStream {
    inner: Mutex<StreamCursor>,
}

#[derive(Default)]
struct StreamCursor {
    bytes: Vec<u8>,
    position: usize,
}

impl HostStream {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn over(bytes: &[u8]) -> Self {
        Self {
            inner: Mutex::new(StreamCursor {
                bytes: bytes.to_vec(),
                position: 0,
            }),
        }
    }

    /// A copy of everything written so far. Reading through a borrow rather than
    /// consuming the stream, because the plugin may still hold a reference to it
    /// when the host wants the bytes.
    pub fn snapshot(&self) -> Vec<u8> {
        self.inner
            .lock()
            .map(|cursor| cursor.bytes.clone())
            .unwrap_or_default()
    }
}

impl Class for HostStream {
    type Interfaces = (IBStream,);
}

impl IBStreamTrait for HostStream {
    unsafe fn read(
        &self,
        buffer: *mut std::ffi::c_void,
        num_bytes: int32,
        num_bytes_read: *mut int32,
    ) -> int32 {
        if buffer.is_null() || num_bytes < 0 {
            return kInvalidArgument;
        }
        let Ok(mut cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        // Past the end reads nothing. Slicing first would index out of range,
        // and a panic here unwinds into the plugin's frame.
        let Some(remaining) = cursor.bytes.get(cursor.position..) else {
            if !num_bytes_read.is_null() {
                // SAFETY: non-null (checked); `IBStream::read`'s out-parameter
                // is the plugin's writable `int32`, live for this call.
                unsafe { *num_bytes_read = 0 };
            }
            return kResultOk;
        };
        let count = remaining.len().min(num_bytes as usize);
        // SAFETY: `IBStream::read` gives a non-null (checked) plugin buffer of at
        // least `num_bytes` bytes; `count` is at most that and at most what
        // `remaining` holds, and the plugin's buffer cannot alias this `Vec`.
        unsafe { ptr::copy_nonoverlapping(remaining.as_ptr(), buffer as *mut u8, count) };
        cursor.position += count;
        if !num_bytes_read.is_null() {
            // SAFETY: non-null (checked); the plugin's own writable out-parameter.
            unsafe { *num_bytes_read = count as int32 };
        }
        kResultOk
    }

    unsafe fn write(
        &self,
        buffer: *mut std::ffi::c_void,
        num_bytes: int32,
        num_bytes_written: *mut int32,
    ) -> int32 {
        if buffer.is_null() || num_bytes < 0 {
            return kInvalidArgument;
        }
        let Ok(mut cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        let count = num_bytes as usize;
        // An unchecked `position + count` wraps in release, which turns the
        // `resize` below into a no-op and the copy into a heap overflow.
        let Some(end) = cursor.position.checked_add(count) else {
            return kOutOfMemory;
        };
        if end > MAX_STREAM_BYTES {
            return kOutOfMemory;
        }
        if cursor.bytes.len() < end {
            cursor.bytes.resize(end, 0);
        }
        let start = cursor.position;
        // SAFETY: `IBStream::write` gives a non-null (checked) plugin buffer of
        // `num_bytes` readable bytes; the destination was resized to at least
        // `start + count` above, and the plugin's buffer cannot alias this `Vec`.
        unsafe {
            ptr::copy_nonoverlapping(
                buffer as *const u8,
                cursor.bytes[start..].as_mut_ptr(),
                count,
            )
        };
        cursor.position = end;
        if !num_bytes_written.is_null() {
            // SAFETY: non-null (checked); the plugin's own writable out-parameter.
            unsafe { *num_bytes_written = count as int32 };
        }
        kResultOk
    }

    unsafe fn seek(&self, pos: int64, mode: int32, result: *mut int64) -> int32 {
        let Ok(mut cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        let origin = match mode {
            mode if mode == IStreamSeekMode_::kIBSeekSet as int32 => 0,
            mode if mode == IStreamSeekMode_::kIBSeekCur as int32 => cursor.position as i64,
            mode if mode == IStreamSeekMode_::kIBSeekEnd as int32 => cursor.bytes.len() as i64,
            _ => return kInvalidArgument,
        };
        let target = origin.saturating_add(pos);
        if target < 0 {
            return kInvalidArgument;
        }
        // Clamped to the end, as the SDK's own `MemoryStream` clamps: a cursor
        // parked past the buffer is a read or a write addressed at memory this
        // stream never has.
        let clamped = (target as u64).min(cursor.bytes.len() as u64) as usize;
        cursor.position = clamped;
        if !result.is_null() {
            // SAFETY: non-null (checked); `seek`'s `result` is the plugin's own
            // writable out-parameter, live for this call.
            unsafe { *result = clamped as int64 };
        }
        kResultOk
    }

    unsafe fn tell(&self, pos: *mut int64) -> int32 {
        let Ok(cursor) = self.inner.lock() else {
            return kInvalidArgument;
        };
        if !pos.is_null() {
            // SAFETY: non-null (checked); `tell`'s `pos` is the plugin's own
            // writable out-parameter, live for this call.
            unsafe { *pos = cursor.position as int64 };
        }
        kResultOk
    }
}

/// The bytes the plugin wrote, or `None` when it refused to write any.
///
/// The distinction is the whole point: a refusal and an empty chunk are different
/// answers, and only the caller knows whether this particular refusal is fatal.
pub(super) fn read_chunk(read: impl FnOnce(*mut IBStream) -> int32) -> Option<Vec<u8>> {
    let stream = ComWrapper::new(HostStream::empty());
    if read(borrowed_ptr::<_, IBStream>(&stream)) != kResultOk {
        return None;
    }
    Some(stream.snapshot())
}

/// Hand the plugin a stream over `bytes` and return its verdict on them.
pub(super) fn write_chunk(bytes: &[u8], write: impl FnOnce(*mut IBStream) -> int32) -> int32 {
    let stream = ComWrapper::new(HostStream::over(bytes));
    write(borrowed_ptr::<_, IBStream>(&stream))
}
