//! Processing-state, transport, status, latency and tail fixtures.

use super::*;

pub(crate) static STUB_LATENCY: AtomicU32 = AtomicU32::new(0);

pub(crate) static LATENCY_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) unsafe extern "C" fn stub_latency_get(_plugin: *const clap_plugin) -> u32 {
    STUB_LATENCY.load(Ordering::Relaxed)
}

pub(crate) static STUB_LATENCY_EXT: clap_plugin_latency = clap_plugin_latency {
    get: Some(stub_latency_get),
};

pub(crate) unsafe extern "C" fn stub_get_extension(
    _plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    let id = unsafe { CStr::from_ptr(id) };
    if id == CLAP_EXT_LATENCY {
        return &STUB_LATENCY_EXT as *const clap_plugin_latency as *const c_void;
    }
    ptr::null()
}

pub(crate) unsafe extern "C" fn stub_activate(
    _plugin: *const clap_plugin,
    _sample_rate: f64,
    _min_frames: u32,
    _max_frames: u32,
) -> bool {
    true
}

/// Address of the `HostCallbackState` that `stub_activate_reflagging` should
/// re-flag, mimicking a plugin that calls `clap_host_latency.changed()` from
/// inside `activate()`. `0` disables the behaviour.
pub(crate) static REFLAG_TARGET: AtomicUsize = AtomicUsize::new(0);

pub(crate) unsafe extern "C" fn stub_activate_reflagging(
    _plugin: *const clap_plugin,
    _sample_rate: f64,
    _min_frames: u32,
    _max_frames: u32,
) -> bool {
    let target = REFLAG_TARGET.load(Ordering::Relaxed);
    if target != 0 {
        // SAFETY: a test stores here the address of a wrapper's boxed
        // `HostCallbackState`, which outlives every activation it triggers.
        unsafe { (*(target as *const HostCallbackState)).mark_latency_dirty() };
    }
    true
}

/// Models an INDEPENDENT `request_restart()` landing from another thread while
/// a re-query is already in flight. On the first activation it raises the flag
/// but leaves the reported latency alone — CLAP cannot surface the new value
/// until a further cycle completes — and only the second activation applies
/// it. A host that clears the flag after one pass loses this change entirely.
pub(crate) static RACE_TARGET: AtomicUsize = AtomicUsize::new(0);

pub(crate) static RACE_ACTIVATIONS: AtomicU32 = AtomicU32::new(0);

pub(crate) static RACE_PENDING_LATENCY: AtomicU32 = AtomicU32::new(0);

pub(crate) unsafe extern "C" fn stub_activate_racing(
    _plugin: *const clap_plugin,
    _sample_rate: f64,
    _min_frames: u32,
    _max_frames: u32,
) -> bool {
    let pass = RACE_ACTIVATIONS.fetch_add(1, Ordering::Relaxed);
    if pass == 0 {
        let target = RACE_TARGET.load(Ordering::Relaxed);
        if target != 0 {
            // SAFETY: a test stores here the address of a wrapper's boxed
            // `HostCallbackState`, which outlives every activation it triggers.
            unsafe { (*(target as *const HostCallbackState)).mark_latency_dirty() };
        }
    } else if pass == 1 {
        STUB_LATENCY.store(
            RACE_PENDING_LATENCY.load(Ordering::Relaxed),
            Ordering::Relaxed,
        );
    }
    true
}

pub(crate) unsafe extern "C" fn stub_deactivate(_plugin: *const clap_plugin) {}

pub(crate) unsafe extern "C" fn stub_start_processing(_plugin: *const clap_plugin) -> bool {
    true
}

pub(crate) unsafe extern "C" fn stub_stop_processing(_plugin: *const clap_plugin) {}

/// How many times a stub plugin's `on_main_thread` ran. Shared because the
/// stub must be a leaked C descriptor; serialised by the lock below.
pub(crate) static MAIN_THREAD_CALLBACKS: AtomicUsize = AtomicUsize::new(0);

pub(crate) static MAIN_THREAD_CALLBACK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) unsafe extern "C" fn stub_on_main_thread(_plugin: *const clap_plugin) {
    MAIN_THREAD_CALLBACKS.fetch_add(1, Ordering::Relaxed);
}

/// A leaked stub `clap_plugin` that declares `on_main_thread`, the core
/// descriptor entry a conforming plugin relies on. Leaked so the pointer
/// outlives the test.
pub(crate) fn main_thread_stub_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.on_main_thread = Some(stub_on_main_thread);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// Pin a stub wrapper's per-instance host state into its host descriptor,
/// exactly as the loader does before the plugin is created, so the
/// plugin's own callbacks find it through `host_data`.
pub(crate) fn pin_host_state(wrapper: &mut ClapWrapper) {
    wrapper._host.host_data = (&*wrapper.host_state as *const HostCallbackState) as *mut c_void;
}

pub(crate) static PROCESSING_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) static STUB_START_CALLS: AtomicU32 = AtomicU32::new(0);

pub(crate) static STUB_STOP_CALLS: AtomicU32 = AtomicU32::new(0);

/// What the stub plugin saw in `clap_process.transport` on its last block.
#[derive(Clone, Copy, Default)]
pub(crate) struct CapturedTransport {
    pub(crate) present: bool,
    pub(crate) flags: u32,
    pub(crate) tempo: f64,
    pub(crate) tsig_num: u16,
    pub(crate) tsig_denom: u16,
    pub(crate) song_pos_beats: i64,
    pub(crate) song_pos_seconds: i64,
}

pub(crate) static CAPTURED_TRANSPORT: std::sync::Mutex<Option<CapturedTransport>> =
    std::sync::Mutex::new(None);

pub(crate) fn captured_transport() -> CapturedTransport {
    CAPTURED_TRANSPORT
        .lock()
        .unwrap()
        .expect("stub plugin should have processed at least one block")
}

/// The thread that last performed each processing transition. This is what
/// makes the affinity claim checkable: ordering says *when* a transition
/// ran, only a thread id says *where*.
pub(crate) static START_CALLER_THREAD: std::sync::Mutex<Option<std::thread::ThreadId>> =
    std::sync::Mutex::new(None);

pub(crate) static STOP_CALLER_THREAD: std::sync::Mutex<Option<std::thread::ThreadId>> =
    std::sync::Mutex::new(None);

pub(crate) unsafe extern "C" fn stub_start_processing_counting(
    _plugin: *const clap_plugin,
) -> bool {
    STUB_START_CALLS.fetch_add(1, Ordering::Relaxed);
    *START_CALLER_THREAD.lock().unwrap() = Some(std::thread::current().id());
    true
}

pub(crate) unsafe extern "C" fn stub_stop_processing_counting(_plugin: *const clap_plugin) {
    STUB_STOP_CALLS.fetch_add(1, Ordering::Relaxed);
    *STOP_CALLER_THREAD.lock().unwrap() = Some(std::thread::current().id());
}

pub(crate) unsafe extern "C" fn stub_process_capturing(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> i32 {
    // SAFETY: the host hands a live process struct for the length of this call.
    let transport = unsafe { (*process).transport };
    let captured = if transport.is_null() {
        CapturedTransport::default()
    } else {
        // SAFETY: a non-null transport is the wrapper's boxed scratch event,
        // live and not written while `process` runs.
        let transport = unsafe { &*transport };
        CapturedTransport {
            present: true,
            flags: transport.flags,
            tempo: transport.tempo,
            tsig_num: transport.tsig_num,
            tsig_denom: transport.tsig_denom,
            song_pos_beats: transport.song_pos_beats,
            song_pos_seconds: transport.song_pos_seconds,
        }
    };
    *CAPTURED_TRANSPORT.lock().unwrap() = Some(captured);
    CLAP_PROCESS_CONTINUE
}

/// Whether the stub below accepts `start_processing`; a test flips it to model
/// a plugin that refuses once and then accepts.
pub(crate) static STUB_START_ACCEPTS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) unsafe extern "C" fn stub_start_processing_refusing(
    _plugin: *const clap_plugin,
) -> bool {
    STUB_START_ACCEPTS.load(Ordering::Relaxed)
}

/// What the failing stub leaves in the output buffers before answering. Not
/// audio, and the value the bus carries if the host copies it out anyway.
pub(crate) const UNDEFINED_SAMPLE: f32 = 0.75;

/// What the engine's output buffer already holds when a block starts — the
/// previous block, which a host that neither writes nor silences leaves
/// sounding.
pub(crate) const STALE_SAMPLE: f32 = -0.5;

/// CLAP's primary category for a plugin that generates rather than
/// processes, as it appears in `clap_plugin_descriptor.features`.
pub(crate) const INSTRUMENT_FEATURE: &CStr = c"instrument";

pub(crate) static STUB_PROCESS_STATUS: AtomicI32 = AtomicI32::new(CLAP_PROCESS_CONTINUE);

pub(crate) static STATUS_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Writes into every declared output channel and *then* answers with the
/// staged status — the exact shape CLAP's "undefined state" describes, and
/// the one a stub that wrote nothing could not tell from a correct host.
pub(crate) unsafe extern "C" fn stub_process_with_status(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> clap_process_status {
    // SAFETY: the host hands a live process struct, unwritten for this call.
    let process = unsafe { &*process };
    for buffer_index in 0..process.audio_outputs_count {
        // SAFETY: `buffer_index < audio_outputs_count`, the table's row count.
        let row = unsafe { process.audio_outputs.add(buffer_index as usize) };
        // SAFETY: a live row of the host's output table, which no one else touches
        // during `process`.
        let buffer = unsafe { &mut *row };
        for channel in 0..buffer.channel_count {
            // SAFETY: `channel < channel_count`, the row's pointer-array length.
            let channel_pointer = unsafe { buffer.data32.add(channel as usize) };
            // SAFETY: a live entry of that pointer array.
            let channel_data = unsafe { *channel_pointer };
            // SAFETY: each channel is `MAX_BUFFER >= frames_count` host-owned samples.
            let samples = unsafe {
                std::slice::from_raw_parts_mut(channel_data, process.frames_count as usize)
            };
            samples.fill(UNDEFINED_SAMPLE);
        }
    }
    STUB_PROCESS_STATUS.load(Ordering::Relaxed)
}

pub(crate) fn status_plugin_ptr() -> *const clap_plugin {
    status_plugin_ptr_with_features(&[])
}

/// The same failing stub, behind a descriptor declaring `features`.
///
/// Leaked deliberately: CLAP requires `clap_plugin.desc` to outlive the
/// plugin, and the stub plugin itself is leaked for the same reason.
pub(crate) fn status_plugin_ptr_with_features(features: &[&'static CStr]) -> *const clap_plugin {
    use clap_sys::plugin::clap_plugin_descriptor;

    let mut feature_pointers: Vec<*const std::os::raw::c_char> =
        features.iter().map(|feature| feature.as_ptr()).collect();
    feature_pointers.push(ptr::null());
    let feature_pointers: &'static [*const std::os::raw::c_char] = Vec::leak(feature_pointers);

    // SAFETY: `clap_plugin_descriptor` is a version struct of integers and raw
    // pointers, for all of which all-zero bytes are valid.
    let mut descriptor: clap_plugin_descriptor = unsafe { mem::zeroed() };
    descriptor.features = feature_pointers.as_ptr();

    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.desc = Box::leak(Box::new(descriptor));
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_with_status);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// Render one block into an output bus that already holds the previous
/// block, and answer what it carries afterwards.
///
/// Pre-filled deliberately: a host that returns without writing leaves the
/// stale block sounding, and an output buffer the test zeroed itself would
/// read as silence either way.
pub(crate) fn process_block_over_stale_output(
    wrapper: &mut ClapWrapper,
    left: f32,
    right: f32,
) -> (f32, f32) {
    let input_left = [left; 8];
    let input_right = [right; 8];
    let mut out_left = [STALE_SAMPLE; 8];
    let mut out_right = [STALE_SAMPLE; 8];
    let inputs: [&[f32]; 2] = [&input_left, &input_right];
    let mut outputs: [&mut [f32]; 2] = [&mut out_left, &mut out_right];
    wrapper.process(&inputs, &mut outputs, 8);
    (out_left[3], out_right[3])
}

pub(crate) static CAPTURED_STEADY_TIMES: std::sync::Mutex<Vec<i64>> =
    std::sync::Mutex::new(Vec::new());

pub(crate) static STEADY_TIME_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) unsafe extern "C" fn stub_process_recording_steady_time(
    _plugin: *const clap_plugin,
    process: *const clap_process,
) -> clap_process_status {
    CAPTURED_STEADY_TIMES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        // SAFETY: the host hands a live process struct for the length of this call.
        .push(unsafe { (*process).steady_time });
    CLAP_PROCESS_CONTINUE
}

pub(crate) fn steady_time_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_recording_steady_time);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

pub(crate) fn take_captured_steady_times() -> Vec<i64> {
    std::mem::take(
        &mut *CAPTURED_STEADY_TIMES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    )
}

pub(crate) static STUB_TAIL: AtomicU32 = AtomicU32::new(0);

pub(crate) static TAIL_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) unsafe extern "C" fn stub_tail_get(_plugin: *const clap_plugin) -> u32 {
    STUB_TAIL.load(Ordering::Relaxed)
}

pub(crate) static STUB_TAIL_EXT: clap_plugin_tail = clap_plugin_tail {
    get: Some(stub_tail_get),
};

pub(crate) unsafe extern "C" fn stub_get_extension_with_tail(
    plugin: *const clap_plugin,
    id: *const i8,
) -> *const c_void {
    // SAFETY: the host only queries with a NUL-terminated `CLAP_EXT_*` id.
    if unsafe { CStr::from_ptr(id) } == CLAP_EXT_TAIL {
        return &STUB_TAIL_EXT as *const clap_plugin_tail as *const c_void;
    }
    // SAFETY: forwards the same instance and NUL-terminated id the host passed.
    unsafe { stub_get_extension(plugin, id) }
}

pub(crate) fn tail_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension_with_tail);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// The status stub answering `clap.tail` too, so a test can drive the
/// process result and the tail declaration independently — the two answers
/// [`ClapWrapper::is_tail_active`] reads together.
pub(crate) fn tail_status_plugin_ptr() -> *const clap_plugin {
    // SAFETY: `clap_plugin` is raw pointers and `Option` fn pointers, for which
    // all-zero bytes are null and `None`.
    let mut plugin: clap_plugin = unsafe { mem::zeroed() };
    plugin.get_extension = Some(stub_get_extension_with_tail);
    plugin.activate = Some(stub_activate);
    plugin.deactivate = Some(stub_deactivate);
    plugin.start_processing = Some(stub_start_processing);
    plugin.stop_processing = Some(stub_stop_processing);
    plugin.process = Some(stub_process_with_status);
    Box::into_raw(Box::new(plugin)) as *const clap_plugin
}

/// The tests below stage both the process status and the tail, so both
/// locks are taken — STATUS first, the order the process-status tests
/// already use, so no two tests ever take the same two locks in opposite
/// orders.
pub(crate) fn lock_status_and_tail() -> (
    std::sync::MutexGuard<'static, ()>,
    std::sync::MutexGuard<'static, ()>,
) {
    let status = STATUS_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let tail = TAIL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    (status, tail)
}
