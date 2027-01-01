//! The VST3 front end: one combined class (component, audio processor and edit
//! controller in one object) over the same DSP, its factory, and the module
//! entry points each platform's host resolves.
//!
//! The factory lists the class seven times: the second differs only in
//! answering one `process` call ([`crate::FAILING_PROCESS_CALL`]) with
//! `kResultFalse`, and the third only in refusing `setProcessing(true)`: both
//! are what a host must not let pass as processed audio. The fourth is shaped
//! like a plugin whose processor is the truth about its parameters: its
//! controller refuses `setParamNormalized` and reads every value back from the
//! processor, and its `setProcessing` answers the SDK's default
//! `kNotImplemented`. The seventh is an instrument: no audio input, an event
//! input bus, and the note-driven voice of [`crate::note_voice`] in place of
//! the echo, with no latency and no tail. The factory also lists the
//! purpose-built bus and restart classes of [`crate::vst3_probe`].

mod component;
mod process;

use crate::state::CHUNK_BYTES;
use std::ffi::{c_char, c_void};
use std::ptr;
use vst3::Steinberg::Vst::TChar;
use vst3::Steinberg::{
    int32, kInvalidArgument, kResultFalse, kResultOk, tresult, FIDString, FUnknown, IBStream,
    IBStreamTrait, IPluginFactory, IPluginFactory2, IPluginFactory2Trait, IPluginFactoryTrait,
    PClassInfo, PClassInfo2, PClassInfo_::ClassCardinality_, PFactoryInfo, TUID,
};
use vst3::{uid, Class, ComRef, ComWrapper};

use component::{Departures, Vst3Echo};

/// The class id of the class that processes every block.
pub const VST3_CLASS_ID: TUID = uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A2);
/// The class id of the class that fails one `process` call.
pub const VST3_PROCESS_ERROR_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A3);
const CLASS_NAME: &str = "Sourdaw Harness Fx";
const PROCESS_ERROR_CLASS_NAME: &str = "Sourdaw Harness Fx Process Error";
/// The class id of the class that refuses to start processing.
pub const VST3_START_REFUSED_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A4);
const START_REFUSED_CLASS_NAME: &str = "Sourdaw Harness Fx Start Refused";
/// The class id of the class whose processor holds the truth about `Gain`.
pub const VST3_PROCESSOR_TRUTH_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A5);
const PROCESSOR_TRUTH_CLASS_NAME: &str = "Sourdaw Harness Fx Processor Truth";
/// The class id of the processor-truth class that also fails one `process`
/// call, flush or block alike.
pub const VST3_PROCESSOR_TRUTH_FAILING_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A6);
const PROCESSOR_TRUTH_FAILING_CLASS_NAME: &str = "Sourdaw Harness Fx Processor Truth Failing";
/// The class id of the processor-truth variant that refuses its first
/// `setProcessing(1)` and accepts every later one.
pub const VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A7);
const PROCESSOR_TRUTH_LATE_START_CLASS_NAME: &str = "Sourdaw Harness Fx Processor Truth Late Start";
/// The class id of the instrument class: it sounds the notes it is sent.
pub const VST3_INSTRUMENT_CLASS_ID: TUID = uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A8);
const INSTRUMENT_CLASS_NAME: &str = "Sourdaw Harness Fx Instrument";

/// The class id of the class that refuses every odd-numbered `setProcessing(1)`
/// (the first, the third, ...) and accepts the even ones, so a host sees
/// refusal episodes separated by recoveries.
pub const VST3_ALTERNATING_START_CLASS_ID: TUID =
    uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4A9);
const ALTERNATING_START_CLASS_NAME: &str = "Sourdaw Harness Fx Alternating Start";

/// How many `setProcessing(1)` calls the slow-start class refuses before it
/// accepts. Equal to the host's per-episode retry cap, so one refusal episode
/// spends the whole budget without the plugin ever accepting inside it.
pub const VST3_SLOW_START_REFUSALS: u32 = 8;
/// The class id of the class that refuses its first
/// [`VST3_SLOW_START_REFUSALS`] `setProcessing(1)` calls and accepts every
/// later one.
pub const VST3_SLOW_START_CLASS_ID: TUID = uid(0x5D0A_F0E5, 0x4A7C_4F1B, 0x9C3E_2B61, 0x7E0D_F4AA);
const SLOW_START_CLASS_NAME: &str = "Sourdaw Harness Fx Slow Start";

/// Read exactly one chunk from a host stream, or `None` when it holds less.
///
/// # Safety
/// `stream`, when non-null, must be live for this call.
pub(super) unsafe fn read_chunk(stream: *mut IBStream) -> Option<[u8; CHUNK_BYTES]> {
    // SAFETY: the caller guarantees the stream is live.
    let stream = unsafe { ComRef::from_raw(stream) }?;
    let mut chunk = [0u8; CHUNK_BYTES];
    let mut filled = 0;
    while filled < CHUNK_BYTES {
        let remaining = &mut chunk[filled..];
        let mut read = 0;
        // SAFETY: `remaining` is writable for its length.
        let result = unsafe {
            stream.read(
                remaining.as_mut_ptr() as *mut c_void,
                remaining.len() as int32,
                &mut read,
            )
        };
        if result != kResultOk || read <= 0 {
            return None;
        }
        filled += read as usize;
    }
    Some(chunk)
}

/// # Safety
/// `stream`, when non-null, must be live for this call.
pub(crate) unsafe fn write_chunk(stream: *mut IBStream, chunk: &[u8]) -> tresult {
    // SAFETY: the caller guarantees the stream is live.
    let Some(stream) = (unsafe { ComRef::from_raw(stream) }) else {
        return kInvalidArgument;
    };
    let mut written = 0;
    while written < chunk.len() {
        let remaining = &chunk[written..];
        let mut count = 0;
        // SAFETY: `remaining` is readable for its length; VST3 declares the
        // buffer mutable but `write` only reads it.
        let result = unsafe {
            stream.write(
                remaining.as_ptr() as *mut c_void,
                remaining.len() as int32,
                &mut count,
            )
        };
        if result != kResultOk || count <= 0 {
            return kResultFalse;
        }
        written += count as usize;
    }
    kResultOk
}

pub(crate) fn write_tchar(target: &mut [TChar], value: &str) {
    let mut written = 0;
    for (slot, unit) in target.iter_mut().zip(value.encode_utf16()) {
        *slot = unit as TChar;
        written += 1;
    }
    if let Some(terminator) = target.get_mut(written) {
        *terminator = 0;
    }
}

fn write_char8(target: &mut [c_char], value: &str) {
    let mut written = 0;
    for (slot, byte) in target.iter_mut().zip(value.bytes()) {
        *slot = byte as c_char;
        written += 1;
    }
    if let Some(terminator) = target.get_mut(written) {
        *terminator = 0;
    }
}

// ── The factory ─────────────────────────────────────────────────────────

struct Factory;

impl Class for Factory {
    type Interfaces = (IPluginFactory2,);
}

/// The id and name of the class at `index` in the factory's list.
fn class_entry(index: int32) -> Option<(TUID, &'static str)> {
    match index {
        0 => Some((VST3_CLASS_ID, CLASS_NAME)),
        1 => Some((VST3_PROCESS_ERROR_CLASS_ID, PROCESS_ERROR_CLASS_NAME)),
        2 => Some((VST3_START_REFUSED_CLASS_ID, START_REFUSED_CLASS_NAME)),
        3 => Some((VST3_PROCESSOR_TRUTH_CLASS_ID, PROCESSOR_TRUTH_CLASS_NAME)),
        4 => Some((
            VST3_PROCESSOR_TRUTH_FAILING_CLASS_ID,
            PROCESSOR_TRUTH_FAILING_CLASS_NAME,
        )),
        5 => Some((
            VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID,
            PROCESSOR_TRUTH_LATE_START_CLASS_NAME,
        )),
        6 => Some((VST3_INSTRUMENT_CLASS_ID, INSTRUMENT_CLASS_NAME)),
        7 => Some((
            VST3_ALTERNATING_START_CLASS_ID,
            ALTERNATING_START_CLASS_NAME,
        )),
        8 => Some((VST3_SLOW_START_CLASS_ID, SLOW_START_CLASS_NAME)),
        probe => crate::vst3_probe::class_at(probe - ECHO_CLASSES),
    }
}

impl IPluginFactoryTrait for Factory {
    unsafe fn getFactoryInfo(&self, info: *mut PFactoryInfo) -> tresult {
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        write_char8(&mut info.vendor, "Sourdaw");
        write_char8(&mut info.url, "");
        write_char8(&mut info.email, "");
        info.flags = 0;
        kResultOk
    }

    unsafe fn countClasses(&self) -> int32 {
        ECHO_CLASSES + crate::vst3_probe::PROBE_CLASSES
    }

    unsafe fn getClassInfo(&self, index: int32, info: *mut PClassInfo) -> tresult {
        let Some((cid, name)) = class_entry(index) else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        info.cid = cid;
        info.cardinality = ClassCardinality_::kManyInstances as int32;
        write_char8(&mut info.category, "Audio Module Class");
        write_char8(&mut info.name, name);
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        cid: FIDString,
        iid: FIDString,
        obj: *mut *mut c_void,
    ) -> tresult {
        if cid.is_null() || iid.is_null() || obj.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: a class id is sixteen bytes.
        let requested = unsafe { *(cid as *const TUID) };
        let departures = if requested == VST3_CLASS_ID {
            Departures::default()
        } else if requested == VST3_PROCESS_ERROR_CLASS_ID {
            Departures {
                fails_a_process_call: true,
                ..Departures::default()
            }
        } else if requested == VST3_START_REFUSED_CLASS_ID {
            Departures {
                refuses_to_start_processing: true,
                ..Departures::default()
            }
        } else if requested == VST3_PROCESSOR_TRUTH_CLASS_ID {
            Departures {
                controller_defers_to_processor: true,
                ..Departures::default()
            }
        } else if requested == VST3_PROCESSOR_TRUTH_FAILING_CLASS_ID {
            Departures {
                controller_defers_to_processor: true,
                fails_a_process_call: true,
                ..Departures::default()
            }
        } else if requested == VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID {
            Departures {
                controller_defers_to_processor: true,
                refuses_first_processing_start: true,
                ..Departures::default()
            }
        } else if requested == VST3_ALTERNATING_START_CLASS_ID {
            Departures {
                refuses_alternate_processing_starts: true,
                ..Departures::default()
            }
        } else if requested == VST3_SLOW_START_CLASS_ID {
            Departures {
                refused_processing_starts: VST3_SLOW_START_REFUSALS,
                ..Departures::default()
            }
        } else if requested == VST3_INSTRUMENT_CLASS_ID {
            Departures {
                instrument: true,
                ..Departures::default()
            }
        } else if let Some(probe) = crate::vst3_probe::create(&requested) {
            // SAFETY: the caller's `iid` and `obj` are checked non-null above.
            return unsafe { hand_out(probe, iid, obj) };
        } else {
            return kInvalidArgument;
        };
        let Some(instance) = ComWrapper::new(Vst3Echo::new(departures)).to_com_ptr::<FUnknown>()
        else {
            return kResultFalse;
        };
        // SAFETY: the caller's `iid` and `obj` are checked non-null above.
        unsafe { hand_out(instance, iid, obj) }
    }
}

impl IPluginFactory2Trait for Factory {
    /// The same list with sub-categories, which is where VST3 says whether a
    /// class is an instrument or an effect.
    unsafe fn getClassInfo2(&self, index: int32, info: *mut PClassInfo2) -> tresult {
        let Some((cid, name)) = class_entry(index) else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is a valid out parameter.
        let info = unsafe { &mut *info };
        info.cid = cid;
        info.cardinality = ClassCardinality_::kManyInstances as int32;
        info.classFlags = 0;
        write_char8(&mut info.category, "Audio Module Class");
        write_char8(&mut info.name, name);
        let sub_categories =
            if cid == VST3_INSTRUMENT_CLASS_ID || crate::vst3_probe::is_instrument_class(&cid) {
                "Instrument"
            } else {
                "Fx"
            };
        write_char8(&mut info.subCategories, sub_categories);
        write_char8(&mut info.vendor, "Sourdaw");
        write_char8(&mut info.version, "1.0.0");
        write_char8(&mut info.sdkVersion, "VST 3.7");
        kResultOk
    }
}

/// The number of [`Vst3Echo`] classes the factory lists before the probes.
const ECHO_CLASSES: int32 = 9;

/// Answer a `createInstance` with the interface `iid` names on `instance`.
///
/// # Safety
/// `iid` must point at a 16-byte interface id and `obj` must be writable.
pub(crate) unsafe fn hand_out(
    instance: vst3::ComPtr<FUnknown>,
    iid: FIDString,
    obj: *mut *mut c_void,
) -> tresult {
    let pointer = instance.as_ptr();
    // SAFETY: `pointer` is a live `FUnknown`, so its vtable pointer is readable.
    let vtbl = unsafe { (*pointer).vtbl };
    // SAFETY: a live `FUnknown`'s vtable is valid.
    let query_interface = unsafe { (*vtbl).queryInterface };
    // SAFETY: `queryInterface` takes its own reference for the caller, and
    // `instance` releases this one on drop; the caller vouches for `iid` and `obj`.
    unsafe { query_interface(pointer, iid as *const TUID, obj) }
}

// ── Module entry points ─────────────────────────────────────────────────

/// The one symbol every platform's host resolves. The caller owns the
/// returned reference.
#[no_mangle]
pub extern "system" fn GetPluginFactory() -> *mut IPluginFactory {
    ComWrapper::new(Factory)
        .to_com_ptr::<IPluginFactory>()
        .map_or(ptr::null_mut(), |factory| factory.into_raw())
}

#[cfg(target_os = "macos")]
#[no_mangle]
pub extern "C" fn bundleEntry(_bundle: *mut c_void) -> bool {
    true
}

#[cfg(target_os = "macos")]
#[no_mangle]
pub extern "C" fn bundleExit() -> bool {
    true
}

#[cfg(all(unix, not(target_os = "macos")))]
#[no_mangle]
pub extern "C" fn ModuleEntry(_library: *mut c_void) -> bool {
    true
}

#[cfg(all(unix, not(target_os = "macos")))]
#[no_mangle]
pub extern "C" fn ModuleExit() -> bool {
    true
}

#[cfg(target_os = "windows")]
#[no_mangle]
pub extern "system" fn InitDll() -> bool {
    true
}

#[cfg(target_os = "windows")]
#[no_mangle]
pub extern "system" fn ExitDll() -> bool {
    true
}
