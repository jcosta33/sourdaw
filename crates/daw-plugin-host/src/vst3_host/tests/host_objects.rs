use crate::vst3_host::Vst3AttributeList;
use std::ffi::{c_void, CString};
use vst3::Steinberg::Vst::IAttributeListTrait;
use vst3::Steinberg::{kResultFalse, kResultOk, uint32};

/// The pointer `getBinary` returns stays readable for as long as the
/// attribute it came from, as the SDK's own list keeps it: a plugin reading
/// two payloads out of one message must not find the first freed.
#[test]
fn a_binary_read_stays_valid_across_a_read_of_another_key() {
    let list = Vst3AttributeList::default();
    let first = CString::new("first").expect("a literal has no null byte");
    let second = CString::new("second").expect("a literal has no null byte");

    // SAFETY: `list` is live, `first` is NUL-terminated, the array has 3 bytes.
    unsafe { list.setBinary(first.as_ptr(), [1u8, 2, 3].as_ptr() as *const c_void, 3) };
    // SAFETY: `list` is live, `second` is NUL-terminated, the array has 64 bytes.
    unsafe { list.setBinary(second.as_ptr(), [9u8; 64].as_ptr() as *const c_void, 64) };

    let mut first_data: *const c_void = std::ptr::null();
    let mut first_size: uint32 = 0;
    // SAFETY: `list` is live, `first` is NUL-terminated, the outputs are
    // writable locals.
    let first_read =
        unsafe { list.getBinary(first.as_ptr(), &mut first_data, &mut first_size) };
    assert_eq!(first_read, kResultOk);
    let mut second_data: *const c_void = std::ptr::null();
    let mut second_size: uint32 = 0;
    // SAFETY: `list` is live, `second` is NUL-terminated, the outputs are
    // writable locals.
    let second_read =
        unsafe { list.getBinary(second.as_ptr(), &mut second_data, &mut second_size) };
    assert_eq!(second_read, kResultOk);

    // SAFETY: `first_data` / `first_size` were lent by the stored attribute,
    // which lives as long as `list` and is not replaced.
    let first_bytes =
        unsafe { std::slice::from_raw_parts(first_data as *const u8, first_size as usize) };
    assert_eq!(first_bytes, &[1, 2, 3]);
    // SAFETY: `second_data` / `second_size` were lent by the stored attribute,
    // which lives as long as `list` and is not replaced.
    let second_bytes =
        unsafe { std::slice::from_raw_parts(second_data as *const u8, second_size as usize) };
    assert_eq!(second_bytes, &[9u8; 64]);
}

#[test]
fn an_attribute_list_round_trips_every_value_kind() {
    let list = Vst3AttributeList::default();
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
    let set_float = unsafe { list.setFloat(key.as_ptr(), 0.5) };
    assert_eq!(set_float, kResultOk);
    let mut float = 0.0f64;
    // SAFETY: `list` is live, `key` is NUL-terminated, `float` is a writable local.
    let got_float = unsafe { list.getFloat(key.as_ptr(), &mut float) };
    assert_eq!(got_float, kResultOk);
    assert_eq!(float, 0.5);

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

    let payload = [1u8, 2, 3];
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
}

pub(super) fn read_string128_prefix(value: &[u16]) -> String {
    let length = value
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(value.len());
    String::from_utf16_lossy(&value[..length])
}

#[test]
fn a_type_mismatch_reads_as_absent_rather_than_as_a_zero() {
    let list = Vst3AttributeList::default();
    let key = CString::new("value").expect("a literal has no null byte");

    // SAFETY: `list` is live and `key` is a NUL-terminated CString.
    unsafe { list.setInt(key.as_ptr(), 3) };
    let mut float = 99.0f64;
    // SAFETY: `list` is live, `key` is NUL-terminated, `float` is a writable local.
    let got_float = unsafe { list.getFloat(key.as_ptr(), &mut float) };
    assert_eq!(got_float, kResultFalse);
    assert_eq!(
        float, 99.0,
        "a refused read leaves the caller's value alone"
    );
}
