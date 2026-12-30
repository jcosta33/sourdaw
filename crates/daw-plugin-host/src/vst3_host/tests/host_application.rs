use crate::vst3_host::tests::host_objects::read_string128_prefix;
use crate::vst3_host::tests::support::attribute_list_drops;
use crate::vst3_host::{read_string128, tuid_from_guid, Vst3HostApplication};
use std::ffi::{c_void, CStr, CString};
use vst3::com_scrape_types::Guid;
use vst3::Steinberg::kNoInterface;
use vst3::Steinberg::Linux::IRunLoop;
use vst3::Steinberg::Vst::{
    IAttributeList, IAttributeListTrait, IComponentHandler, IComponentHandler2,
    IHostApplicationTrait, IMessage, IMessageTrait, IPlugInterfaceSupportTrait, String128,
};
use vst3::Steinberg::{
    kNotImplemented, kResultFalse, kResultOk, tresult, uint32, FUnknown, IPlugView, TUID,
};
use vst3::{ComPtr, Interface};

#[test]
fn the_host_names_itself_to_the_plugin() {
    let mut name: String128 = [0; 128];
    let application = Vst3HostApplication;

    // SAFETY: `name` is a live, writable `String128` local.
    assert_eq!(unsafe { application.getName(&mut name) }, kResultOk);
    assert_eq!(read_string128(&name), "Sourdaw");
}

/// A component that cannot allocate a message cannot talk to its controller
/// at all, so this is the one class the host must be able to create.
#[test]
fn the_host_creates_the_message_class_a_plugin_asks_for() {
    let application = Vst3HostApplication;
    let mut cid = tuid_from_guid(&IMessage::IID);
    let mut iid = tuid_from_guid(&IMessage::IID);
    let mut object: *mut c_void = std::ptr::null_mut();

    // SAFETY: `cid`, `iid` and `object` are live, writable locals.
    let created = unsafe {
        application.createInstance(&mut cid, &mut iid, &mut object as *mut *mut c_void)
    };

    assert_eq!(created, kResultOk);
    assert!(!object.is_null());
    // SAFETY: `createInstance` succeeded for the IMessage iid, so `object` is
    // an IMessage carrying the one reference the caller now owns.
    let message = unsafe { ComPtr::<IMessage>::from_raw(object as *mut IMessage) }
        .expect("the created object is a message");
    let id = CString::new("sourdaw.test").expect("a literal has no null byte");
    // SAFETY: `message` is live and `id` is a NUL-terminated CString.
    unsafe { message.setMessageID(id.as_ptr()) };
    // SAFETY: `message` is live.
    let read_ptr = unsafe { message.getMessageID() };
    // SAFETY: `read_ptr` points at the message's stored CString, set above and
    // alive as long as `message`.
    let read = unsafe { CStr::from_ptr(read_ptr) };
    assert_eq!(read, id.as_c_str());
}

#[test]
fn the_host_refuses_a_class_it_does_not_implement() {
    let application = Vst3HostApplication;
    let mut cid: TUID = [7; 16];
    let mut iid: TUID = [7; 16];
    let mut object: *mut c_void = std::ptr::dangling_mut::<u8>() as *mut c_void;

    // SAFETY: `cid`, `iid` and `object` are live, writable locals.
    let created = unsafe { application.createInstance(&mut cid, &mut iid, &mut object) };
    assert_eq!(created, kNotImplemented);
    assert!(
        object.is_null(),
        "a refused creation leaves no stale pointer behind"
    );
}

fn create_instance(cid: &Guid, iid: &Guid) -> (tresult, *mut c_void) {
    let application = Vst3HostApplication;
    let mut cid = tuid_from_guid(cid);
    let mut iid = tuid_from_guid(iid);
    let mut object: *mut c_void = std::ptr::dangling_mut::<u8>() as *mut c_void;
    // SAFETY: `cid`, `iid` and `object` are live, writable locals.
    let created = unsafe { application.createInstance(&mut cid, &mut iid, &mut object) };
    (created, object)
}

/// A plugin builds stream attributes and message payloads in a standalone
/// list it asks the host for. The list is the caller's: it arrives holding
/// the one reference the caller releases, and that release frees it.
#[test]
fn the_host_creates_a_standalone_attribute_list_the_caller_owns() {
    let drops_before = attribute_list_drops();
    let (created, object) = create_instance(&IAttributeList::IID, &IAttributeList::IID);

    assert_eq!(created, kResultOk);
    // SAFETY: `createInstance` succeeded for the IAttributeList iid, so `object`
    // is an IAttributeList carrying the one reference the caller now owns.
    let list = unsafe { ComPtr::<IAttributeList>::from_raw(object as *mut IAttributeList) }
        .expect("the created object is an attribute list");
    let key = CString::new("value").expect("a literal has no null byte");
    // SAFETY: `list` is live and `key` is a NUL-terminated CString.
    let set_int = unsafe { list.setInt(key.as_ptr(), -12) };
    assert_eq!(set_int, kResultOk);
    let mut integer = 0i64;
    // SAFETY: `list` is live, `key` is NUL-terminated, `integer` is a writable local.
    let got_int = unsafe { list.getInt(key.as_ptr(), &mut integer) };
    assert_eq!(got_int, kResultOk);
    assert_eq!(integer, -12);

    // SAFETY: `list` is live and `key` is a NUL-terminated CString.
    let set_float = unsafe { list.setFloat(key.as_ptr(), 0.25) };
    assert_eq!(set_float, kResultOk);
    let mut float = 0.0f64;
    // SAFETY: `list` is live, `key` is NUL-terminated, `float` is a writable local.
    let got_float = unsafe { list.getFloat(key.as_ptr(), &mut float) };
    assert_eq!(got_float, kResultOk);
    assert_eq!(float, 0.25);

    let text: Vec<u16> = "hi\0".encode_utf16().collect();
    // SAFETY: `list` is live, `key` is NUL-terminated, `text` ends in a NUL unit.
    let set_string = unsafe { list.setString(key.as_ptr(), text.as_ptr()) };
    assert_eq!(set_string, kResultOk);
    let mut read = [0u16; 8];
    // SAFETY: `list` is live, `key` is NUL-terminated, `read` holds the 16
    // bytes passed as the size.
    let got_string = unsafe { list.getString(key.as_ptr(), read.as_mut_ptr(), 16) };
    assert_eq!(got_string, kResultOk);
    assert_eq!(read_string128_prefix(&read), "hi");

    let payload = [4u8, 5, 6];
    // SAFETY: `list` is live, `key` is NUL-terminated, `payload` has 3 readable bytes.
    let set_binary =
        unsafe { list.setBinary(key.as_ptr(), payload.as_ptr() as *const c_void, 3) };
    assert_eq!(set_binary, kResultOk);
    let mut data: *const c_void = std::ptr::null();
    let mut size: uint32 = 0;
    // SAFETY: `list` is live, `key` is NUL-terminated, `data` and `size` are
    // writable locals.
    let got_binary = unsafe { list.getBinary(key.as_ptr(), &mut data, &mut size) };
    assert_eq!(got_binary, kResultOk);
    // SAFETY: `getBinary` lent `data` / `size` from the stored attribute, which
    // lives as long as `list` and is not replaced before this read.
    let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, size as usize) };
    assert_eq!(bytes, &payload);
    assert_eq!(
        attribute_list_drops(),
        drops_before,
        "the caller still holds it"
    );

    drop(list);
    assert_eq!(
        attribute_list_drops(),
        drops_before + 1,
        "releasing the caller's one reference frees the list"
    );
}

/// COM hands back the interface the caller named, not the one the class
/// happens to implement first: `FUnknown` is always answerable.
#[test]
fn the_host_answers_the_interface_a_creation_names() {
    let (created, object) = create_instance(&IMessage::IID, &FUnknown::IID);
    assert_eq!(created, kResultOk);
    // SAFETY: `createInstance` succeeded for the FUnknown iid, so `object` is
    // an FUnknown carrying the one reference the caller now owns.
    let unknown = unsafe { ComPtr::<FUnknown>::from_raw(object as *mut FUnknown) }
        .expect("the created object is an FUnknown");
    assert!(unknown.cast::<IMessage>().is_some());

    let (created, object) = create_instance(&IAttributeList::IID, &FUnknown::IID);
    assert_eq!(created, kResultOk);
    // SAFETY: `createInstance` succeeded for the FUnknown iid, so `object` is
    // an FUnknown carrying the one reference the caller now owns.
    let unknown = unsafe { ComPtr::<FUnknown>::from_raw(object as *mut FUnknown) }
        .expect("the created object is an FUnknown");
    assert!(unknown.cast::<IAttributeList>().is_some());
}

/// A class the host creates, asked for an interface it does not have, is
/// refused the COM way and leaves nothing allocated.
#[test]
fn the_host_refuses_an_interface_the_created_class_lacks() {
    let drops_before = attribute_list_drops();
    let (created, object) = create_instance(&IAttributeList::IID, &IMessage::IID);
    assert_eq!(created, kNoInterface);
    assert!(object.is_null());
    assert_eq!(
        attribute_list_drops(),
        drops_before + 1,
        "the list built for the refused request is freed"
    );

    let (created, object) = create_instance(&IMessage::IID, &IAttributeList::IID);
    assert_eq!(created, kNoInterface);
    assert!(object.is_null());
}

/// Answering "supported" to everything sends plugins down paths this host
/// cannot serve.
#[test]
fn interface_support_answers_from_the_list_the_host_implements() {
    let application = Vst3HostApplication;
    let as_tuid = tuid_from_guid;

    let supported = as_tuid(&IComponentHandler::IID);
    // SAFETY: `supported` is a live TUID local.
    let supported_answer = unsafe { application.isPlugInterfaceSupported(&supported) };
    assert_eq!(supported_answer, kResultOk);

    // `IComponentHandler2` is the interface `setDirty` arrives through. A
    // plugin that asks before using it must be told it exists, or it will
    // never make the call however well the handler implements it.
    let handler2 = as_tuid(&IComponentHandler2::IID);
    // SAFETY: `handler2` is a live TUID local.
    let handler2_answer = unsafe { application.isPlugInterfaceSupported(&handler2) };
    assert_eq!(handler2_answer, kResultOk);

    // The editor path is implemented, so a plugin that asks whether it can
    // put a view up gets a true answer rather than a refusal.
    let view = as_tuid(&IPlugView::IID);
    // SAFETY: `view` is a live TUID local.
    let view_answer = unsafe { application.isPlugInterfaceSupported(&view) };
    assert_eq!(view_answer, kResultOk);

    let wayland = as_tuid(&vst3::Steinberg::IWaylandHost::IID);
    // SAFETY: `wayland` is a live TUID local.
    let wayland_answer = unsafe { application.isPlugInterfaceSupported(&wayland) };
    assert_eq!(
        wayland_answer, kResultFalse,
        "no Wayland embedding path is implemented, and claiming one would be a lie"
    );
}

/// The run loop is the one host interface whose availability is a platform
/// fact rather than a code fact: on Linux an editor cannot run without it,
/// and everywhere else the platform's own loop already runs the editor.
#[test]
fn run_loop_support_is_answered_per_platform() {
    let application = Vst3HostApplication;
    let run_loop = tuid_from_guid(&IRunLoop::IID);

    let expected = if cfg!(target_os = "linux") {
        kResultOk
    } else {
        kResultFalse
    };
    // SAFETY: `run_loop` is a live TUID local.
    let answer = unsafe { application.isPlugInterfaceSupported(&run_loop) };
    assert_eq!(answer, expected);
}
