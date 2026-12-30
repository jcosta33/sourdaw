use super::*;
use crate::descriptor::STATE_PLUGIN_ID;
use crate::factory::FACTORY;
use std::ptr;

struct Stream {
    bytes: Vec<u8>,
    position: usize,
    max_transfer: usize,
    failure: Option<i64>,
}

unsafe extern "C" fn write(stream: *const clap_ostream, buffer: *const c_void, size: u64) -> i64 {
    // SAFETY: the test supplies a live stream.
    let context = unsafe { (*stream).ctx };
    // SAFETY: the context points to this callback's exclusively borrowed fixture.
    let stream = unsafe { &mut *context.cast::<Stream>() };
    if let Some(failure) = stream.failure {
        return failure;
    }
    let count = (size as usize).min(stream.max_transfer);
    // SAFETY: the caller supplies at least size readable bytes.
    let bytes = unsafe { std::slice::from_raw_parts(buffer.cast::<u8>(), count) };
    stream.bytes.extend_from_slice(bytes);
    count as i64
}

unsafe extern "C" fn read(stream: *const clap_istream, buffer: *mut c_void, size: u64) -> i64 {
    // SAFETY: the test supplies a live stream.
    let context = unsafe { (*stream).ctx };
    // SAFETY: the context points to this callback's exclusively borrowed fixture.
    let stream = unsafe { &mut *context.cast::<Stream>() };
    if let Some(failure) = stream.failure {
        return failure;
    }
    let count = (size as usize)
        .min(stream.max_transfer)
        .min(stream.bytes.len() - stream.position);
    // SAFETY: the caller supplies size writable bytes, disjoint from the context's bytes.
    unsafe {
        ptr::copy_nonoverlapping(
            stream.bytes[stream.position..].as_ptr(),
            buffer.cast::<u8>(),
            count,
        );
    }
    stream.position += count;
    count as i64
}

struct Plugin(*const clap_plugin);

impl Plugin {
    fn new() -> Self {
        // SAFETY: the static factory and terminated ID are live; the fixture ignores the host.
        let plugin = unsafe {
            FACTORY.create_plugin.unwrap()(
                &FACTORY,
                ptr::null(),
                STATE_PLUGIN_ID.as_ptr().cast(),
            )
        };
        assert!(!plugin.is_null());
        Self(plugin)
    }

    fn instance(&self) -> &Instance {
        // SAFETY: this fixture owns the plugin until Drop.
        unsafe { instance_from_plugin(self.0) }.unwrap()
    }

    fn save(&self, stream: &mut Stream) -> bool {
        let output = clap_ostream {
            ctx: (stream as *mut Stream).cast(),
            write: Some(write),
        };
        // SAFETY: the plugin and writable stream context outlive the callback.
        unsafe { super::save(self.0, &output) }
    }

    fn load(&self, stream: &mut Stream) -> bool {
        let input = clap_istream {
            ctx: (stream as *mut Stream).cast(),
            read: Some(read),
        };
        // SAFETY: the plugin and readable stream context outlive the callback.
        unsafe { super::load(self.0, &input) }
    }
}

impl Drop for Plugin {
    fn drop(&mut self) {
        // SAFETY: this fixture owns the live plugin.
        let destroy = unsafe { (*self.0).destroy }.unwrap();
        // SAFETY: this fixture exclusively owns the instance and destroys it once.
        unsafe { destroy(self.0) };
    }
}

fn stream(bytes: Vec<u8>, max_transfer: usize) -> Stream {
    Stream {
        bytes,
        position: 0,
        max_transfer,
        failure: None,
    }
}

#[test]
fn state_callbacks_complete_short_stream_transfers_without_restoring_history() {
    let source = Plugin::new();
    source.instance().tone.set_level(0.75);
    source
        .instance()
        .transport_observations
        .as_ref()
        .unwrap()
        .store(PLAYING, Ordering::Relaxed);
    let mut saved = stream(Vec::new(), 2);
    assert!(source.save(&mut saved));
    assert_eq!(saved.bytes.len(), CHUNK_BYTES);
    assert_eq!(
        decode(saved.bytes.as_slice().try_into().unwrap()),
        Some(0.75)
    );
    assert_eq!(saved.bytes[13], PLAYING);

    let target = Plugin::new();
    let mut input = stream(saved.bytes, 3);
    assert!(target.load(&mut input));
    assert_eq!(target.instance().tone.level(), 0.75);
    assert_eq!(encode(target.instance()).unwrap()[13], 0);
}

#[test]
fn stream_errors_and_impossible_counts_refuse_without_mutating_state() {
    let plugin = Plugin::new();
    plugin.instance().tone.set_level(0.375);
    let before = encode(plugin.instance()).unwrap();
    let mut candidate = before;
    candidate[5..13].copy_from_slice(&0.875f64.to_le_bytes());
    for failure in [-1, 0, CHUNK_BYTES as i64 + 1] {
        let mut input = stream(candidate.to_vec(), CHUNK_BYTES);
        input.failure = Some(failure);
        assert!(!plugin.load(&mut input));
        assert_eq!(encode(plugin.instance()).unwrap(), before);

        let mut output = stream(Vec::new(), CHUNK_BYTES);
        output.failure = Some(failure);
        assert!(!plugin.save(&mut output));
    }
}
