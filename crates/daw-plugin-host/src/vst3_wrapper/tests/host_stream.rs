//! Host-owned stream bounds and cursor behavior.

use super::*;

// ── Host stream ─────────────────────────────────────────────────────────

/// Every argument these take crosses the COM boundary from a plugin, where a
/// Rust panic is undefined behaviour rather than an unwind.
///
/// # Safety
/// Nothing beyond `HostStream::write`'s own contract, which `bytes` and the local
/// out-parameter below meet; the signature is `unsafe` only because it wraps that call.
unsafe fn write_bytes(stream: &HostStream, bytes: &[u8]) -> tresult {
    let mut written = 0;
    // SAFETY: `bytes` is a readable slice of `bytes.len()` bytes (`write` only
    // reads through the `*mut` cast) and `written` a live local out-parameter.
    unsafe {
        stream.write(
            bytes.as_ptr() as *mut std::ffi::c_void,
            bytes.len() as int32,
            &mut written,
        )
    }
}

/// A plugin may seek anywhere. Parking the cursor where it asked turns the next
/// write into a resize to whatever number it named.
#[test]
fn a_seek_past_the_end_parks_the_cursor_at_the_end() {
    let stream = HostStream::over(b"1234");
    let mut landed = -1;

    // SAFETY: `landed` is a live local out-parameter.
    let sought = unsafe {
        stream.seek(
            1_000_000,
            IStreamSeekMode_::kIBSeekSet as int32,
            &mut landed,
        )
    };
    // SAFETY: `write_bytes` passes a valid slice and a local out-parameter.
    let written = unsafe { write_bytes(&stream, b"56") };

    assert_eq!(sought, kResultOk);
    assert_eq!(landed, 4, "the cursor was left past the end of the buffer");
    assert_eq!(written, kResultOk);
    assert_eq!(stream.snapshot(), b"123456".to_vec());
}

/// Reading at the end answers "no bytes" rather than slicing from a position the
/// buffer does not have.
#[test]
fn a_read_at_the_end_of_the_stream_returns_no_bytes() {
    let stream = HostStream::over(b"1234");
    let mut landed = -1;
    // SAFETY: `landed` is a live local out-parameter.
    unsafe { stream.seek(0, IStreamSeekMode_::kIBSeekEnd as int32, &mut landed) };

    let mut buffer = [0u8; 8];
    let mut read = -1;
    // SAFETY: `buffer` is a local array of `buffer.len()` writable bytes and `read` a live local.
    let result = unsafe {
        stream.read(
            buffer.as_mut_ptr() as *mut std::ffi::c_void,
            buffer.len() as int32,
            &mut read,
        )
    };

    assert_eq!(result, kResultOk);
    assert_eq!(read, 0);
}

/// `kIBSeekEnd` plus an offset is arithmetic on a plugin-supplied number. Left
/// unsaturated it overflows, and an overflow panic in a debug build unwinds into
/// the plugin's frame.
#[test]
fn a_seek_from_the_end_by_a_huge_offset_does_not_overflow() {
    let stream = HostStream::over(b"1234");
    let mut landed = -1;

    // SAFETY: `landed` is a live local out-parameter.
    let sought = unsafe {
        stream.seek(
            int64::MAX,
            IStreamSeekMode_::kIBSeekEnd as int32,
            &mut landed,
        )
    };
    // SAFETY: `write_bytes` passes a valid slice and a local out-parameter.
    let written = unsafe { write_bytes(&stream, b"5") };

    assert_eq!(sought, kResultOk);
    assert_eq!(landed, 4);
    assert_eq!(written, kResultOk);
    assert_eq!(stream.snapshot(), b"12345".to_vec());
}

/// A length no host has memory for comes back as a result code the plugin is
/// required to handle, rather than being attempted as an allocation.
#[test]
fn a_write_larger_than_the_stream_ceiling_is_refused() {
    let stream = HostStream::empty();
    let byte = [0u8; 1];
    let mut written = -1;

    // SAFETY: `byte` is a readable local; the stream refuses `int32::MAX` bytes
    // before reading any of them, so the claimed length is never dereferenced.
    let result = unsafe {
        stream.write(
            byte.as_ptr() as *mut std::ffi::c_void,
            int32::MAX,
            &mut written,
        )
    };

    assert_eq!(result, kOutOfMemory);
    assert!(
        stream.snapshot().is_empty(),
        "the stream grew for a write it refused"
    );
}

/// Null pointers, negative lengths, unknown seek modes and a seek before the
/// start all arrive from the plugin's side of a COM call. Every one of them must
/// come back as a result code.
#[test]
fn no_stream_call_panics_on_an_argument_a_plugin_supplied() {
    let stream = HostStream::over(b"1234");
    let mut byte = [0u8; 1];
    let scratch = byte.as_mut_ptr() as *mut std::ffi::c_void;

    // SAFETY: this is the abuse the methods exist to survive: a null buffer is
    // refused before any access, and a null out-parameter is skipped.
    let result = unsafe { stream.read(ptr::null_mut(), 1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a negative length is refused before the buffer or out-parameter is touched.
    let result = unsafe { stream.read(scratch, -1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a null buffer is refused before any access.
    let result = unsafe { stream.write(ptr::null_mut(), 1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a negative length is refused before the buffer or out-parameter is touched.
    let result = unsafe { stream.write(scratch, -1, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a seek before the start is refused; the null out-parameter is never written.
    let result = unsafe { stream.seek(-1, IStreamSeekMode_::kIBSeekSet as int32, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: a seek before the start is refused; the null out-parameter is never written.
    let result = unsafe {
        stream.seek(
            int64::MIN,
            IStreamSeekMode_::kIBSeekCur as int32,
            ptr::null_mut(),
        )
    };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: an unknown seek mode is refused; the null out-parameter is never written.
    let result = unsafe { stream.seek(0, 99, ptr::null_mut()) };
    assert_eq!(result, kInvalidArgument);
    // SAFETY: `tell` skips a null out-parameter.
    let result = unsafe { stream.tell(ptr::null_mut()) };
    assert_eq!(result, kResultOk);
    assert_eq!(stream.snapshot(), b"1234".to_vec());
}
