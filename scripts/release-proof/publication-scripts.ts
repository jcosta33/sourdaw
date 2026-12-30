export const ATOMIC_RENAME_HELPER = String.raw`
import ctypes
import errno
import hashlib
import json
import os
import stat
import sys

source = os.fsencode(sys.argv[1])
destination = os.fsencode(sys.argv[2])
expected_dev = int(sys.argv[3])
expected_ino = int(sys.argv[4])
expected_parent_dev = int(sys.argv[5])
expected_parent_ino = int(sys.argv[6])
payload = json.load(sys.stdin)
expected_files = {entry["path"]: entry for entry in payload["files"]}
expected_entries = {entry["path"]: entry for entry in payload["entries"]}
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
source_file_flags = os.O_RDONLY | os.O_NOFOLLOW
destination_file_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
destination_parent = os.path.dirname(destination) or b"."
destination_name = os.path.basename(destination)

if not destination_name or b"/" in destination_name:
    raise SystemExit(18)

expected_directories = set()
for path in expected_files:
    parts = path.split("/")
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise SystemExit(18)
    for index in range(1, len(parts)):
        expected_directories.add("/".join(parts[:index]))
for path, entry in expected_entries.items():
    parts = path.split("/")
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise SystemExit(18)
    if entry["kind"] == "directory":
        expected_directories.add(path)

def same_identity(metadata, expected):
    return str(metadata.st_dev) == expected["dev"] and str(metadata.st_ino) == expected["ino"]

def same_file(metadata, expected):
    return (
        stat.S_ISREG(metadata.st_mode)
        and metadata.st_nlink == 1
        and same_identity(metadata, expected)
        and metadata.st_size == expected["size"]
        and str(metadata.st_mtime_ns) == expected["mtimeNs"]
        and str(metadata.st_ctime_ns) == expected["ctimeNs"]
    )

observed_files = set()
observed_directories = set()
created_entries = {}
staging = None
staging_name = None
staging_descriptor = None
receipt_emitted = False

def owned_entry(path, metadata, kind):
    return {
        "dev": str(metadata.st_dev),
        "ino": str(metadata.st_ino),
        "kind": kind,
        "path": path,
    }

def emit_receipt(path, root_metadata):
    global receipt_emitted
    if receipt_emitted:
        return
    receipt_emitted = True
    json.dump(
        {
            "entries": sorted(created_entries.values(), key=lambda entry: entry["path"]),
            "identity": {"dev": str(root_metadata.st_dev), "ino": str(root_metadata.st_ino)},
            "path": os.fsdecode(path),
        },
        sys.stdout,
        separators=(",", ":"),
    )

def fail(code):
    if staging is not None:
        try:
            root_metadata = os.fstat(staging_descriptor) if staging_descriptor is not None else os.lstat(staging)
            emit_receipt(staging, root_metadata)
        except OSError:
            pass
    raise SystemExit(code)

def path_matches(path, expected_dev, expected_ino):
    try:
        metadata = os.lstat(path)
    except OSError:
        return False
    return metadata.st_dev == expected_dev and metadata.st_ino == expected_ino

libc = ctypes.CDLL(None, use_errno=True)
try:
    if sys.platform == "darwin":
        publish = libc.renameatx_np
        publish.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        publish.restype = ctypes.c_int
        exclusive_flag = 4
    elif sys.platform.startswith("linux"):
        publish = libc.renameat2
        publish.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        publish.restype = ctypes.c_int
        exclusive_flag = 1
    else:
        os.write(2, b"exclusive rename primitive unavailable on this platform\n")
        raise SystemExit(69)
except AttributeError as error:
    os.write(2, ("exclusive rename primitive unavailable: " + str(error) + "\n").encode())
    raise SystemExit(69)

def write_all(descriptor, chunk):
    remaining = memoryview(chunk)
    while remaining:
        written = os.write(descriptor, remaining)
        if written <= 0:
            fail(18)
        remaining = remaining[written:]

def copy_tree(source_directory, destination_directory, prefix=""):
    for name in os.listdir(source_directory):
        relative = name if prefix == "" else prefix + "/" + name
        before = os.stat(name, dir_fd=source_directory, follow_symlinks=False)
        if stat.S_ISDIR(before.st_mode):
            if relative not in expected_directories:
                fail(18)
            expected_directory = expected_entries.get(relative)
            if expected_directory is not None and not same_identity(before, expected_directory):
                fail(18)
            source_child = os.open(name, directory_flags, dir_fd=source_directory)
            os.mkdir(name, 0o700, dir_fd=destination_directory)
            destination_child = os.open(name, directory_flags, dir_fd=destination_directory)
            try:
                opened = os.fstat(source_child)
                if opened.st_dev != before.st_dev or opened.st_ino != before.st_ino:
                    fail(18)
                if expected_directory is not None and not same_identity(opened, expected_directory):
                    fail(18)
                created_entries[relative] = owned_entry(relative, os.fstat(destination_child), "directory")
                copy_tree(source_child, destination_child, relative)
                after = os.stat(name, dir_fd=source_directory, follow_symlinks=False)
                if after.st_dev != opened.st_dev or after.st_ino != opened.st_ino:
                    fail(18)
            finally:
                os.close(destination_child)
                os.close(source_child)
            observed_directories.add(relative)
            continue
        expected = expected_files.get(relative)
        if expected is None or not same_file(before, expected):
            fail(18)
        source_file = os.open(name, source_file_flags, dir_fd=source_directory)
        destination_file = os.open(name, destination_file_flags, 0o600, dir_fd=destination_directory)
        try:
            opened = os.fstat(source_file)
            if not same_file(opened, expected):
                fail(18)
            created_entries[relative] = owned_entry(relative, os.fstat(destination_file), "entry")
            digest = hashlib.sha256()
            consumed = 0
            while True:
                chunk = os.read(source_file, 1024 * 1024)
                if not chunk:
                    break
                consumed += len(chunk)
                if consumed > expected["size"]:
                    fail(18)
                digest.update(chunk)
                write_all(destination_file, chunk)
            after = os.fstat(source_file)
            if not same_file(after, expected) or consumed != expected["size"] or digest.hexdigest() != expected["digest"]:
                fail(18)
        finally:
            os.close(destination_file)
            os.close(source_file)
        final_path = os.stat(name, dir_fd=source_directory, follow_symlinks=False)
        if not same_file(final_path, expected):
            fail(18)
        observed_files.add(relative)

parent_descriptor = os.open(destination_parent, directory_flags)
source_descriptor = os.open(source, directory_flags)
try:
    parent_metadata = os.fstat(parent_descriptor)
    if (
        parent_metadata.st_dev != expected_parent_dev
        or parent_metadata.st_ino != expected_parent_ino
        or not path_matches(destination_parent, expected_parent_dev, expected_parent_ino)
    ):
        raise SystemExit(19)
    source_metadata = os.fstat(source_descriptor)
    if (
        source_metadata.st_dev != expected_dev
        or source_metadata.st_ino != expected_ino
        or not path_matches(source, expected_dev, expected_ino)
    ):
        raise SystemExit(18)
    for _ in range(128):
        staging_name = b"." + destination_name + b".publication-helper-" + os.urandom(16).hex().encode()
        try:
            os.mkdir(staging_name, 0o700, dir_fd=parent_descriptor)
            break
        except FileExistsError:
            continue
    else:
        raise OSError("could not allocate exclusive helper staging")
    staging = os.path.join(destination_parent, staging_name)
    staging_descriptor = os.open(staging_name, directory_flags, dir_fd=parent_descriptor)
    copy_tree(source_descriptor, staging_descriptor)
except SystemExit:
    raise
except BaseException as error:
    os.write(2, ("trusted publication snapshot: " + str(error) + "\n").encode())
    fail(1)
finally:
    os.close(source_descriptor)
if observed_files != set(expected_files) or observed_directories != expected_directories:
    fail(18)
if not path_matches(source, expected_dev, expected_ino):
    fail(18)
if not path_matches(destination_parent, expected_parent_dev, expected_parent_ino):
    fail(19)
staging_metadata = os.fstat(staging_descriptor)
os.close(staging_descriptor)
staging_descriptor = None
result = publish(parent_descriptor, staging_name, parent_descriptor, destination_name, exclusive_flag)
if result == 0:
    destination_metadata = os.stat(destination_name, dir_fd=parent_descriptor, follow_symlinks=False)
    if (
        destination_metadata.st_dev != staging_metadata.st_dev
        or destination_metadata.st_ino != staging_metadata.st_ino
        or not path_matches(destination_parent, expected_parent_dev, expected_parent_ino)
    ):
        emit_receipt(destination, destination_metadata)
        raise SystemExit(19)
    emit_receipt(destination, destination_metadata)
    os.close(parent_descriptor)
    raise SystemExit(0)
failure = ctypes.get_errno()
os.write(2, ("exclusive rename: " + os.strerror(failure) + "\n").encode())
emit_receipt(staging, staging_metadata)
os.close(parent_descriptor)
raise SystemExit(17 if failure == errno.EEXIST else 1)
`;

export const OWNED_PATH_REMOVER = String.raw`
import ctypes
import errno
import json
import os
import stat
import sys

quarantine_parent_path = os.fsencode(sys.argv[1])
quarantine_name = os.fsencode(sys.argv[2])
expected_parent_dev = int(sys.argv[3])
expected_parent_ino = int(sys.argv[4])
expected_root_dev = int(sys.argv[5])
expected_root_ino = int(sys.argv[6])
expected_payload_dev = int(sys.argv[7])
expected_payload_ino = int(sys.argv[8])
expected_entries = {entry["path"]: entry for entry in json.load(sys.stdin)}
directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
observed_entries = set()

def same_identity(metadata, expected_dev, expected_ino):
    return metadata.st_dev == expected_dev and metadata.st_ino == expected_ino

def entry_kind(metadata):
    return "directory" if stat.S_ISDIR(metadata.st_mode) else "entry"

def path_matches(path, expected_dev, expected_ino):
    try:
        metadata = os.lstat(path)
    except OSError:
        return False
    return same_identity(metadata, expected_dev, expected_ino)

libc = ctypes.CDLL(None, use_errno=True)
try:
    if sys.platform == "darwin":
        exclusive_rename = libc.renameatx_np
        exclusive_rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        exclusive_rename.restype = ctypes.c_int
        exclusive_flag = 4
    elif sys.platform.startswith("linux"):
        exclusive_rename = libc.renameat2
        exclusive_rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        exclusive_rename.restype = ctypes.c_int
        exclusive_flag = 1
    else:
        raise SystemExit(69)
except AttributeError:
    raise SystemExit(69)

def private_name():
    return b".sourdaw-remove-" + os.urandom(16).hex().encode()

def move_exclusive(parent, name):
    encoded_name = os.fsencode(name)
    for _ in range(128):
        moved_name = private_name()
        if exclusive_rename(parent, encoded_name, parent, moved_name, exclusive_flag) == 0:
            return moved_name
        failure = ctypes.get_errno()
        if failure != errno.EEXIST:
            raise SystemExit(20)
    raise SystemExit(20)

def inspect_directory(directory, prefix=""):
    for name in os.listdir(directory):
        relative = name if prefix == "" else prefix + "/" + name
        expected = expected_entries.get(relative)
        before = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if (
            expected is None
            or not same_identity(before, int(expected["dev"]), int(expected["ino"]))
            or entry_kind(before) != expected["kind"]
        ):
            raise SystemExit(20)
        observed_entries.add(relative)
        if stat.S_ISDIR(before.st_mode):
            child = os.open(name, directory_flags, dir_fd=directory)
            try:
                opened = os.fstat(child)
                if not same_identity(opened, before.st_dev, before.st_ino):
                    raise SystemExit(20)
                inspect_directory(child, relative)
            finally:
                os.close(child)

def remove_entry(parent, name, relative, expected):
    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    expected_dev = int(expected["dev"])
    expected_ino = int(expected["ino"])
    expected_kind = expected["kind"]
    if not same_identity(before, expected_dev, expected_ino) or entry_kind(before) != expected_kind:
        raise SystemExit(20)
    if stat.S_ISDIR(before.st_mode):
        child = os.open(name, directory_flags, dir_fd=parent)
        try:
            opened = os.fstat(child)
            if not same_identity(opened, expected_dev, expected_ino):
                raise SystemExit(20)
            for child_name in os.listdir(child):
                child_relative = child_name if relative == "" else relative + "/" + child_name
                expected_child = expected_entries.get(child_relative)
                if expected_child is None:
                    raise SystemExit(20)
                remove_entry(child, child_name, child_relative, expected_child)
        finally:
            os.close(child)
    after = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(after, expected_dev, expected_ino) or entry_kind(after) != expected_kind:
        raise SystemExit(20)
    moved_name = move_exclusive(parent, name)
    moved = os.stat(moved_name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(moved, expected_dev, expected_ino) or entry_kind(moved) != expected_kind:
        os.write(2, b"replacement preserved under private quarantine name\n")
        raise SystemExit(20)
    if expected_kind == "directory":
        os.rmdir(moved_name, dir_fd=parent)
    else:
        os.unlink(moved_name, dir_fd=parent)

parent = os.open(quarantine_parent_path, directory_flags)
root = os.open(quarantine_name, directory_flags, dir_fd=parent)
try:
    opened_parent = os.fstat(parent)
    opened_root = os.fstat(root)
    if (
        not same_identity(opened_parent, expected_parent_dev, expected_parent_ino)
        or not path_matches(quarantine_parent_path, expected_parent_dev, expected_parent_ino)
        or not same_identity(opened_root, expected_root_dev, expected_root_ino)
    ):
        raise SystemExit(20)
    payload = os.stat(b"tree", dir_fd=root, follow_symlinks=False)
    if not same_identity(payload, expected_payload_dev, expected_payload_ino):
        raise SystemExit(20)
    if stat.S_ISDIR(payload.st_mode):
        payload_descriptor = os.open(b"tree", directory_flags, dir_fd=root)
        try:
            inspect_directory(payload_descriptor)
        finally:
            os.close(payload_descriptor)
    if observed_entries != set(expected_entries):
        raise SystemExit(20)
    remove_entry(
        root,
        b"tree",
        "",
        {"dev": str(expected_payload_dev), "ino": str(expected_payload_ino), "kind": entry_kind(payload)},
    )
    if (
        not same_identity(os.fstat(root), expected_root_dev, expected_root_ino)
        or not path_matches(quarantine_parent_path, expected_parent_dev, expected_parent_ino)
    ):
        raise SystemExit(20)
    root_path_metadata = os.stat(quarantine_name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(root_path_metadata, expected_root_dev, expected_root_ino):
        raise SystemExit(20)
    moved_root_name = move_exclusive(parent, quarantine_name)
    moved_root = os.stat(moved_root_name, dir_fd=parent, follow_symlinks=False)
    if not same_identity(moved_root, expected_root_dev, expected_root_ino):
        raise SystemExit(20)
    os.rmdir(moved_root_name, dir_fd=parent)
finally:
    os.close(root)
    os.close(parent)
`;
