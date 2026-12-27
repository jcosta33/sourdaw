import contextlib
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from scripts import guestKernelArchives


def archive(spec, content):
    name, _, qualified = spec.partition(":")
    arch, _, version = qualified.partition("=")
    file = f"{name}_{version.replace(':', '%3a')}_{arch}.deb"
    return {
        "spec": spec,
        "size": len(content),
        "sha256": hashlib.sha256(content).hexdigest(),
        "filename": f"pool/main/{name[0]}/{name}/{name}_{version.split(':')[-1]}_{arch}.deb",
        "file": file,
    }


IMAGE = b"generic kernel image"
MODULES = b"kernel modules containing snd-seq"
ARCHIVES = [
    archive("linux-image-7.0.0-48-generic:amd64=7.0.0-48.48", IMAGE),
    archive("linux-modules-7.0.0-48-generic:amd64=7.0.0-48.48", MODULES),
]
CONTENTS = {ARCHIVES[0]["filename"]: IMAGE, ARCHIVES[1]["filename"]: MODULES}
# The key the script computed for these archives before the manifest carried a file name.
KERNEL_KEY = "guest-kernel-debs-v1-6ec3254cd387a18464b906c646771c5b53f91d68671528f9e2ad163c5d234a1f"


def write_archives(path, image=IMAGE):
    (path / "image.deb").write_bytes(image)
    (path / "modules.deb").write_bytes(MODULES)


def apt_directory(command):
    return Path(command[command.index("env", 5) + 1].removeprefix("--chdir="))


def sources(apt=None, curl=None):
    """A subprocess.run double: `apt` handles the first source, `curl` each file of the second."""
    calls = []

    def run(command, *, check):
        calls.append(command)
        if command[0] != "curl":
            apt(command)
            return
        url = command[-1]
        target = Path(command[command.index("--output") + 1])
        curl(url.removeprefix("http://archive.ubuntu.com/ubuntu/"), target)

    return run, calls


def fail(code):
    def command(*_):
        raise subprocess.CalledProcessError(code, "source")

    return command


def deliver(filename, target):
    target.write_bytes(CONTENTS[filename])


class Records(dict):
    """Like python-apt's package records: an absent field reads "" and only a filled one is `in`."""

    def __missing__(self, field):
        return ""

    def __contains__(self, field):
        return bool(self.get(field))

    def lookup(self, entry):
        self.clear()
        self.update(entry[0].record)
        return True


def version(name, number, arch, content, **record):
    fields = {
        "Package": name,
        "Version": number,
        "Architecture": arch,
        "SHA256": hashlib.sha256(content).hexdigest(),
        "Size": str(len(content)),
        "Filename": f"pool/universe/{name[0]}/{name}/{name}_{number.split(':')[-1]}_{arch}.deb",
        **record,
    }
    package_file = SimpleNamespace(origin="Ubuntu", record=fields)
    return SimpleNamespace(
        parent_pkg=SimpleNamespace(name=name), ver_str=number, arch=arch, file_list=[(package_file, 1)],
    )


TRUSTED_SOURCES = SimpleNamespace(find_index=lambda source: SimpleNamespace(is_trusted=True))

# Shortened records from the resolute-updates amd64v3 index; the contents are stand-ins.
QEMU_X86 = version(
    "qemu-system-x86", "1:10.2.1+ds-1ubuntu3.4", "amd64", b"variant emulator",
    Filename="pool/main/q/qemu/qemu-system-x86_10.2.1+ds-1ubuntu3.4_amd64v3.deb",
    **{"Architecture-Variant": "amd64v3"},
)
QEMU_DATA = version(
    "qemu-system-data", "1:10.2.1+ds-1ubuntu3.4", "all", b"independent data",
    Filename="pool/main/q/qemu/qemu-system-data_10.2.1+ds-1ubuntu3.4_all.deb",
)
MODULES_RECORD = version(
    "linux-modules-7.0.0-56-generic", "7.0.0-56.56", "amd64", b"modules",
    Filename="pool/main/l/linux/linux-modules-7.0.0-56-generic_7.0.0-56.56_amd64.deb",
)

SIMULATION = """NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
Reading package lists...
The following NEW packages will be installed:
  busybox-static qemu-system-data qemu-system-x86
Inst busybox-static (1:1.36.1-6ubuntu3.1 Ubuntu:24.04/noble-updates [amd64])
Inst libfdt1 [1.7.0-2build1] (1.7.0-2ubuntu0.1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64]) []
Inst qemu-system-data (1:8.2.2+ds-0ubuntu1.7 Ubuntu:24.04/noble-updates [all])
Conf busybox-static (1:1.36.1-6ubuntu3.1 Ubuntu:24.04/noble-updates [amd64])
"""


def tool_cache():
    versions = {
        "busybox-static:amd64": [version("busybox-static", "1:1.36.1-6ubuntu3.1", "amd64", b"busybox")],
        "libfdt1:amd64": [
            version("libfdt1", "1.7.0-2build1", "amd64", b"old fdt"),
            version("libfdt1", "1.7.0-2ubuntu0.1", "amd64", b"new fdt"),
        ],
        "qemu-system-data:amd64": [version("qemu-system-data", "1:8.2.2+ds-0ubuntu1.7", "all", b"data")],
    }
    return {name: SimpleNamespace(version_list=list_) for name, list_ in versions.items()}


class GuestKernelArchiveTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cache = self.root / "guest-kernel-archives"

    def acquire(self, run, *, seed=False, archives=ARCHIVES, cache_hit=False):
        log = io.StringIO()
        with patch.object(subprocess, "run", side_effect=run), contextlib.redirect_stdout(log):
            directory = guestKernelArchives.acquire(archives, self.cache, seed=seed, cache_hit=cache_hit)
        return directory, log.getvalue()

    def test_warm_archives_bypass_apt(self):
        self.cache.mkdir()
        write_archives(self.cache)
        with patch.object(subprocess, "run") as download:
            result = guestKernelArchives.acquire(ARCHIVES, self.cache, seed=False, cache_hit=True)
        self.assertEqual(result, self.cache)
        download.assert_not_called()

    def test_exact_cold_download_populates_seed(self):
        def download(command, *, check):
            self.assertTrue(check)
            self.assertEqual(command[3:5], ["bash", "scripts/aptWithoutMicrosoftFeed.sh"])
            self.assertEqual(command[5:9], ["--deadline", "4m", "--", "env"])
            self.assertEqual(apt_directory(command).parent, self.cache.parent)
            self.assertFalse(self.cache.exists())
            self.assertEqual(command[10:12], ["apt-get", "download"])
            self.assertEqual(command[12:], [archive["spec"] for archive in ARCHIVES])
            write_archives(apt_directory(command))

        with patch.object(subprocess, "run", side_effect=download) as invocation:
            result = guestKernelArchives.acquire(ARCHIVES, self.cache, seed=True, cache_hit=False)
        self.assertEqual(result, self.cache)
        invocation.assert_called_once()

    def test_cache_with_same_size_wrong_content_is_refused_when_both_sources_are_down(self):
        self.cache.mkdir()
        write_archives(self.cache, image=b"x" * len(IMAGE))
        run, _ = sources(apt=fail(124), curl=fail(28))
        with self.assertRaisesRegex(ValueError, "no source delivered"):
            self.acquire(run, cache_hit=True)

    def test_second_source_delivers_after_the_first_times_out(self):
        for seed in (False, True):
            with self.subTest(seed=seed):
                run, calls = sources(apt=fail(124), curl=deliver)
                directory, log = self.acquire(run, seed=seed)
                self.assertTrue(guestKernelArchives.verified_archives(directory, ARCHIVES))
                self.assertEqual(sorted(path.name for path in directory.iterdir()),
                                 sorted(item["file"] for item in ARCHIVES))
                self.assertEqual([call[-1] for call in calls[1:]],
                                 [f"http://archive.ubuntu.com/ubuntu/{item['filename']}" for item in ARCHIVES])
                for call in calls[1:]:
                    for option in ("--fail", "--connect-timeout", "--speed-limit", "--speed-time", "--max-time"):
                        self.assertIn(option, call)
                    self.assertLessEqual(int(call[call.index("--max-time") + 1]), 360)
                self.assertIn("APT mirror failed: timed out", log)
                if seed:
                    self.assertEqual(directory, self.cache)

    def test_partial_file_from_the_first_source_does_not_reach_the_result(self):
        def interrupted(command):
            (apt_directory(command) / "partial.deb").write_bytes(b"partial")
            (apt_directory(command) / ARCHIVES[0]["file"]).write_bytes(IMAGE[:3])
            raise subprocess.CalledProcessError(100, "apt-get")

        run, _ = sources(apt=interrupted, curl=deliver)
        directory, _ = self.acquire(run, seed=True)
        self.assertEqual(sorted(path.name for path in directory.iterdir()),
                         sorted(item["file"] for item in ARCHIVES))
        self.assertTrue(guestKernelArchives.verified_archives(directory, ARCHIVES))

    def test_wrong_bytes_from_the_second_source_are_refused_without_a_retry(self):
        def tampered(filename, target):
            target.write_bytes(b"x" * len(CONTENTS[filename]))

        run, calls = sources(apt=fail(124), curl=tampered)
        with self.assertRaisesRegex(ValueError, "integrity verification") as failure:
            self.acquire(run)
        self.assertEqual(len(calls), 1 + len(ARCHIVES))
        message = str(failure.exception)
        self.assertIn("from http://archive.ubuntu.com/ubuntu/", message)
        self.assertIn("after the APT mirror failed: timed out after 4m", message)
        self.assertIn(f"not matching: {ARCHIVES[0]['file']}, {ARCHIVES[1]['file']}", message)

    def fetch_from_ubuntu_spending(self, seconds):
        """Runs the second source with a clock that each curl moves on by `seconds`."""
        now = [1000.0]

        def slow(filename, target):
            now[0] += seconds
            deliver(filename, target)

        run, calls = sources(apt=fail(124), curl=slow)
        with patch.object(guestKernelArchives.time, "monotonic", side_effect=lambda: now[0]):
            try:
                self.acquire(run)
                failure = None
            except ValueError as error:
                failure = str(error)
        limits = [call[call.index("--max-time") + 1] for call in calls if call[0] == "curl"]
        return limits, failure

    def test_each_file_from_the_second_source_gets_only_the_time_left(self):
        limits, failure = self.fetch_from_ubuntu_spending(100)
        self.assertEqual(limits, ["360", "260"])
        self.assertIsNone(failure)

    def test_second_source_out_of_time_starts_no_further_file(self):
        limits, failure = self.fetch_from_ubuntu_spending(359.5)
        self.assertEqual(limits, ["360"])
        self.assertIn("exceeded 360 s", failure)
        self.assertIn(f"still missing: {ARCHIVES[1]['file']}", failure)

    def test_both_sources_failing_names_each_reason_and_the_missing_files(self):
        def second_file_stalls(filename, target):
            if filename == ARCHIVES[1]["filename"]:
                raise subprocess.CalledProcessError(28, "curl")
            deliver(filename, target)

        run, _ = sources(apt=fail(100), curl=second_file_stalls)
        with self.assertRaises(ValueError) as failure:
            self.acquire(run)
        message = str(failure.exception)
        self.assertIn("APT mirror: apt-get exited 100", message)
        self.assertIn("http://archive.ubuntu.com/ubuntu/: curl exited 28", message)
        self.assertIn(f"still missing: {ARCHIVES[1]['file']}", message)
        self.assertNotIn(ARCHIVES[0]["file"], message)

    def test_unsafe_package_state_stops_before_the_second_source(self):
        for code in (1, 2, 130, 143):
            with self.subTest(code=code):
                run, calls = sources(apt=fail(code), curl=deliver)
                with self.assertRaises(subprocess.CalledProcessError) as failure:
                    self.acquire(run)
                self.assertEqual(failure.exception.returncode, code)
                self.assertEqual(len(calls), 1)

    def test_no_archives_means_no_download(self):
        with patch.object(subprocess, "run") as download:
            directory = guestKernelArchives.acquire([], self.cache, seed=True, cache_hit=False)
        self.assertEqual(list(directory.iterdir()), [])
        download.assert_not_called()

    def test_wrong_bytes_from_the_mirror_name_it_and_the_file(self):
        def download(command):
            directory = apt_directory(command)
            (directory / ARCHIVES[0]["file"]).write_bytes(b"x" * len(IMAGE))
            (directory / ARCHIVES[1]["file"]).write_bytes(MODULES)

        run, _ = sources(apt=download)
        with self.assertRaisesRegex(ValueError, "integrity verification") as failure:
            self.acquire(run)
        message = str(failure.exception)
        self.assertIn("from the APT mirror", message)
        self.assertIn(f"not matching: {ARCHIVES[0]['file']}", message)
        self.assertNotIn(ARCHIVES[1]["file"], message)

    def test_unexpected_extra_file_is_named(self):
        def download(command):
            directory = apt_directory(command)
            for item in ARCHIVES:
                (directory / item["file"]).write_bytes(CONTENTS[item["filename"]])
            (directory / "extra.deb").write_bytes(b"extra")

        run, _ = sources(apt=download)
        with self.assertRaisesRegex(ValueError, "not matching: extra.deb"):
            self.acquire(run)

    def test_incomplete_extra_or_symlink_archives_are_rejected(self):
        self.cache.mkdir()
        write_archives(self.cache)
        image = self.cache / "image.deb"
        image.unlink()
        self.assertFalse(guestKernelArchives.verified_archives(self.cache, ARCHIVES))

        target = self.root / "image.deb"
        target.write_bytes(IMAGE)
        image.symlink_to(target)
        self.assertFalse(guestKernelArchives.verified_archives(self.cache, ARCHIVES))

        image.unlink()
        write_archives(self.cache)
        (self.cache / "extra.deb").touch()
        self.assertFalse(guestKernelArchives.verified_archives(self.cache, ARCHIVES))

    def resolve(self, arguments, resolver, result):
        output = self.root / "outputs"
        output.write_text("")
        with patch.dict(os.environ, {"RUNNER_TEMP": str(self.root), "GITHUB_OUTPUT": str(output)}):
            with patch("sys.argv", ["guestKernelArchives.py", "resolve", *arguments]):
                with patch.object(guestKernelArchives, resolver, return_value=result):
                    with contextlib.redirect_stdout(io.StringIO()):
                        guestKernelArchives.main()
        return dict(line.split("=", 1) for line in output.read_text().splitlines())

    def test_kernel_set_keeps_its_cache_path_and_key(self):
        outputs = self.resolve([], "resolve_archives", ("7.0.0-48-generic", ARCHIVES))
        self.assertEqual(outputs, {"kernel": "7.0.0-48-generic", "key": KERNEL_KEY})
        self.assertEqual(json.loads((self.root / "guest-kernel-archives.json").read_text()), ARCHIVES)

    def test_tools_set_has_its_own_manifest_and_key_prefix(self):
        outputs = self.resolve(["--set", "tools"], "resolve_tools", ARCHIVES)
        self.assertEqual(list(outputs), ["key"])
        self.assertEqual(outputs["key"], KERNEL_KEY.replace("guest-kernel-", "guest-tools-"))
        self.assertEqual(json.loads((self.root / "guest-tools-archives.json").read_text()), ARCHIVES)

    def test_manifest_key_changes_with_archive_identity_and_content(self):
        keys = {
            self.resolve([], "resolve_archives", ("7.0.0-48-generic", archives))["key"]
            for archives in [
                ARCHIVES,
                [archive(ARCHIVES[0]["spec"].replace("48.48", "48.49"), IMAGE), ARCHIVES[1]],
                [archive(ARCHIVES[0]["spec"].replace("amd64", "arm64"), IMAGE), ARCHIVES[1]],
                [archive(ARCHIVES[0]["spec"], b"rebuilt image"), ARCHIVES[1]],
            ]
        }
        self.assertEqual(len(keys), 4)

    def test_simulated_installs_become_exact_native_specs_and_apt_file_names(self):
        archives = guestKernelArchives.tool_archives(SIMULATION, tool_cache(), Records(), TRUSTED_SOURCES, "amd64")
        self.assertEqual([item["spec"] for item in archives], [
            "busybox-static:amd64=1:1.36.1-6ubuntu3.1",
            "libfdt1:amd64=1.7.0-2ubuntu0.1",
            "qemu-system-data:amd64=1:8.2.2+ds-0ubuntu1.7",
        ])
        self.assertEqual([item["file"] for item in archives], [
            "busybox-static_1%3a1.36.1-6ubuntu3.1_amd64.deb",
            "libfdt1_1.7.0-2ubuntu0.1_amd64.deb",
            "qemu-system-data_1%3a8.2.2+ds-0ubuntu1.7_all.deb",
        ])
        self.assertEqual(archives[1]["sha256"], hashlib.sha256(b"new fdt").hexdigest())

    def test_nothing_to_install_resolves_to_an_empty_list(self):
        self.assertEqual(
            guestKernelArchives.tool_archives("Reading package lists...\n", {}, Records(), TRUSTED_SOURCES, "amd64"), []
        )

    def test_unparsable_install_line_is_refused(self):
        with self.assertRaisesRegex(ValueError, "Could not parse"):
            guestKernelArchives.tool_archives("Inst libfdt1 1.7.0\n", tool_cache(), Records(), TRUSTED_SOURCES, "amd64")

    def test_version_missing_from_the_apt_cache_is_refused(self):
        line = "Inst libfdt1 (9.9 Ubuntu:24.04/noble [amd64])\n"
        with self.assertRaisesRegex(ValueError, "APT cache has no libfdt1:amd64=9.9"):
            guestKernelArchives.tool_archives(line, tool_cache(), Records(), TRUSTED_SOURCES, "amd64")

    def test_tools_resolve_to_what_apt_simulates_installing(self):
        metadata = (None, tool_cache(), Records(), TRUSTED_SOURCES, "amd64")
        simulated = SimpleNamespace(stdout=SIMULATION)
        with patch.dict(os.environ, {"LC_ALL": "de_DE.UTF-8"}):
            with patch.object(guestKernelArchives, "apt_metadata", return_value=metadata):
                with patch.object(subprocess, "run", return_value=simulated) as apt:
                    archives = guestKernelArchives.resolve_tools()
        apt.assert_called_once()
        self.assertEqual(apt.call_args.args[0], [
            "apt-get", "--simulate", "install", "-y", "--no-install-recommends",
            "qemu-system-x86", "virtme-ng", "busybox-static",
        ])
        self.assertEqual(apt.call_args.kwargs["env"]["LC_ALL"], "C")
        self.assertEqual([item["spec"] for item in archives], [
            "busybox-static:amd64=1:1.36.1-6ubuntu3.1",
            "libfdt1:amd64=1.7.0-2ubuntu0.1",
            "qemu-system-data:amd64=1:8.2.2+ds-0ubuntu1.7",
        ])

    def test_failed_simulation_shows_what_apt_printed_and_keeps_its_status(self):
        """Runs the script itself, with stand-ins for python-apt and apt-get."""
        (self.root / "apt_pkg.py").write_text(
            "from types import SimpleNamespace\n"
            "init = lambda: None\n"
            "Cache = PackageRecords = lambda argument: None\n"
            "SourceList = lambda: SimpleNamespace(read_main_list=lambda: None)\n"
            "config = SimpleNamespace(find=lambda key: 'amd64')\n"
        )
        apt_get = self.root / "apt-get"
        apt_get.write_text(
            "#!/bin/sh\n"
            "echo 'The following packages have unmet dependencies:'\n"
            "echo 'E: Unable to correct problems' >&2\n"
            "exit 100\n"
        )
        apt_get.chmod(0o755)
        script = Path(guestKernelArchives.__file__)
        run = subprocess.run(
            [sys.executable, "-B", str(script), "resolve", "--set", "tools"],
            capture_output=True, text=True, check=False,
            env={**os.environ, "PYTHONPATH": str(self.root), "RUNNER_TEMP": str(self.root),
                 "PATH": f"{self.root}{os.pathsep}{os.environ['PATH']}"},
        )
        log = run.stdout + run.stderr
        self.assertIn("The following packages have unmet dependencies:", log)
        self.assertIn("E: Unable to correct problems", log)
        self.assertEqual(run.returncode, 100)

    def install(self, directory, archives):
        """Runs the install operation as the hosted installer does, without runner variables."""
        (directory.parent / "guest-tools-archives.json").write_text(json.dumps(archives))
        apt_archives = Path(tempfile.mkdtemp(dir=self.root))
        with patch.object(guestKernelArchives, "APT_ARCHIVE_DIRECTORY", apt_archives):
            with patch.object(subprocess, "run") as apt:
                with patch.dict(os.environ, {}, clear=True):
                    with patch("sys.argv", ["guestKernelArchives.py", "install", "--directory", str(directory)]):
                        guestKernelArchives.main()
        return sorted(path.name for path in apt_archives.iterdir()), apt

    def assert_installed_without_downloading(self, apt):
        apt.assert_called_once_with(
            ["apt-get", "install", "-y", "--no-install-recommends", "--no-download",
             *guestKernelArchives.GUEST_TOOLS],
            check=True,
        )

    def test_install_hands_verified_archives_to_apt_without_downloading(self):
        for archives in ([], ARCHIVES):
            with self.subTest(count=len(archives)):
                directory = Path(tempfile.mkdtemp(dir=self.root))
                for item in archives:
                    (directory / item["file"]).write_bytes(CONTENTS[item["filename"]])
                installed, apt = self.install(directory, archives)
                self.assertEqual(installed, sorted(item["file"] for item in archives))
                self.assert_installed_without_downloading(apt)

    def test_install_refuses_files_that_changed_after_verification(self):
        same_size = b"x" * len(IMAGE)
        for files in (
            {ARCHIVES[0]["file"]: same_size, ARCHIVES[1]["file"]: MODULES},
            {ARCHIVES[0]["file"]: MODULES, ARCHIVES[1]["file"]: IMAGE},
            {ARCHIVES[0]["file"]: IMAGE},
        ):
            with self.subTest(files=files):
                directory = Path(tempfile.mkdtemp(dir=self.root))
                for name, content in files.items():
                    (directory / name).write_bytes(content)
                with self.assertRaisesRegex(ValueError, "do not match the manifest"):
                    self.install(directory, ARCHIVES)

    def test_archive_file_name_takes_the_architecture_variant_when_the_record_has_one(self):
        for candidate, file in (
            (QEMU_X86, "qemu-system-x86_1%3a10.2.1+ds-1ubuntu3.4_amd64v3.deb"),
            (MODULES_RECORD, "linux-modules-7.0.0-56-generic_7.0.0-56.56_amd64.deb"),
            (QEMU_DATA, "qemu-system-data_1%3a10.2.1+ds-1ubuntu3.4_all.deb"),
        ):
            with self.subTest(file=file):
                archived = guestKernelArchives.trusted_archive(Records(), TRUSTED_SOURCES, candidate)
                self.assertEqual(archived["file"], file)

    def test_unexpected_architecture_variant_is_refused(self):
        for variant in ("../amd64", "amd64.v3", "AMD64V3"):
            with self.subTest(variant=variant):
                candidate = version("libfdt1", "1.7.2", "amd64", IMAGE, **{"Architecture-Variant": variant})
                with self.assertRaisesRegex(ValueError, "architecture variant"):
                    guestKernelArchives.trusted_archive(Records(), TRUSTED_SOURCES, candidate)

    def test_empty_integrity_fields_are_refused_by_package_name(self):
        for field, message in (
            ("SHA256", "libfdt1 has invalid integrity metadata"),
            ("Size", "libfdt1 has invalid integrity metadata"),
            ("Filename", "libfdt1 has no plain Ubuntu pool path"),
        ):
            with self.subTest(field=field):
                candidate = version("libfdt1", "1.7.2", "amd64", IMAGE, **{field: ""})
                with self.assertRaisesRegex(ValueError, message):
                    guestKernelArchives.trusted_archive(Records(), TRUSTED_SOURCES, candidate)

    def test_fallback_leaves_the_first_source_directory_alone(self):
        left_behind = []

        def locked_leftover(command):
            locked = apt_directory(command) / "partial"
            locked.mkdir()
            (locked / "root-owned").write_bytes(b"partial")
            locked.chmod(0o500)
            self.addCleanup(locked.chmod, 0o700)
            left_behind.append(locked / "root-owned")
            raise subprocess.CalledProcessError(124, "apt-get")

        run, _ = sources(apt=locked_leftover, curl=deliver)
        directory, _ = self.acquire(run, seed=True)
        self.assertEqual(directory, self.cache)
        self.assertTrue(guestKernelArchives.verified_archives(directory, ARCHIVES))
        self.assertEqual(left_behind[0].read_bytes(), b"partial")

    def test_failed_seed_leaves_nothing_at_the_cached_path(self):
        def tampered(filename, target):
            target.write_bytes(b"x" * len(CONTENTS[filename]))

        for curl in (tampered, fail(28)):
            with self.subTest(curl=curl):
                run, _ = sources(apt=fail(124), curl=curl)
                with self.assertRaises(ValueError):
                    self.acquire(run, seed=True)
                self.assertFalse(self.cache.exists())

    def test_fallback_download_reaches_apt_under_the_variant_file_name(self):
        candidates = [QEMU_X86, QEMU_DATA]
        archives = [guestKernelArchives.trusted_archive(Records(), TRUSTED_SOURCES, item) for item in candidates]
        contents = {
            archives[0]["filename"]: b"variant emulator",
            archives[1]["filename"]: b"independent data",
        }

        def from_ubuntu(filename, target):
            target.write_bytes(contents[filename])

        run, _ = sources(apt=fail(124), curl=from_ubuntu)
        directory, _ = self.acquire(run, archives=archives)
        installed, apt = self.install(directory, archives)
        self.assertEqual(installed, [
            "qemu-system-data_1%3a10.2.1+ds-1ubuntu3.4_all.deb",
            "qemu-system-x86_1%3a10.2.1+ds-1ubuntu3.4_amd64v3.deb",
        ])
        self.assert_installed_without_downloading(apt)

    def test_hash_must_come_from_a_trusted_ubuntu_index(self):
        candidate = version("linux-image-7.0.0-48-generic", "7.0.0-48.48", "amd64", IMAGE,
                            Filename=ARCHIVES[0]["filename"])
        package_file = candidate.file_list[0][0]
        index = SimpleNamespace(is_trusted=True)
        trusted = SimpleNamespace(find_index=lambda source: index)
        self.assertEqual(guestKernelArchives.trusted_archive(Records(), trusted, candidate), ARCHIVES[0])
        package_file.record["Version"] = "7.0.0-48.49"
        with self.assertRaisesRegex(ValueError, "does not match"):
            guestKernelArchives.trusted_archive(Records(), trusted, candidate)
        package_file.record["Version"] = "7.0.0-48.48"
        index.is_trusted = False
        with self.assertRaisesRegex(ValueError, "trusted Ubuntu archive"):
            guestKernelArchives.trusted_archive(Records(), trusted, candidate)
        index.is_trusted = True
        package_file.origin = "Third party"
        with self.assertRaisesRegex(ValueError, "trusted Ubuntu archive"):
            guestKernelArchives.trusted_archive(Records(), trusted, candidate)

    def test_filename_outside_the_pool_is_refused(self):
        for filename in (
            "dists/noble/libfdt1.deb", "pool/../etc/libfdt1.deb", "pool/main/../../libfdt1.deb",
            "/pool/main/libfdt1.deb", "http://example.invalid/pool/libfdt1.deb", "pool/main/libfdt1.deb?x=1",
        ):
            with self.subTest(filename=filename):
                candidate = version("libfdt1", "1.7.0", "amd64", IMAGE, Filename=filename)
                with self.assertRaisesRegex(ValueError, "pool path"):
                    guestKernelArchives.trusted_archive(Records(), TRUSTED_SOURCES, candidate)
