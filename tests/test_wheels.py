import concurrent.futures
import hashlib
import io
import os
import pathlib
import shutil
import subprocess
import sys
import threading
import time
from typing import NamedTuple
from unittest import mock
import zipfile

import pytest

from sky.backends import wheel_utils


class CachedWheel(NamedTuple):
    source: pathlib.Path
    upload: pathlib.Path
    digest: str


def _cached_wheel(tmp_path: pathlib.Path,
                  monkeypatch: pytest.MonkeyPatch) -> CachedWheel:
    """Seed a built wheel so publication tests need no pip subprocess."""
    package = tmp_path / 'sky'
    package.mkdir()
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w') as wheel:
        wheel.writestr('sky/__init__.py', 'complete package')
    contents = archive.getvalue()
    digest = hashlib.md5(contents, usedforsecurity=False).hexdigest()
    cache = tmp_path / 'cache'
    source = cache / digest / f'skypilot-{wheel_utils.sky.__version__}-test.whl'
    source.parent.mkdir(parents=True)
    source.write_bytes(contents)
    uploads = tmp_path / 'uploads'
    uploads.mkdir()
    monkeypatch.setattr(wheel_utils, 'SKY_PACKAGE_PATH', package)
    monkeypatch.setattr(wheel_utils, 'WHEEL_DIR', cache)
    monkeypatch.setattr(wheel_utils, '_WHEEL_LOCK_PATH',
                        tmp_path / 'wheel.lock')
    monkeypatch.setattr(wheel_utils.tempfile, 'tempdir', str(uploads))
    return CachedWheel(source, uploads / digest / source.name, digest)


@pytest.mark.parametrize('cached', ['missing', 'valid', 'truncated', 'wrong'])
def test_build_wheels_reuses_or_repairs_upload(tmp_path: pathlib.Path,
                                               monkeypatch: pytest.MonkeyPatch,
                                               cached: str) -> None:
    cache = _cached_wheel(tmp_path, monkeypatch)
    contents = cache.source.read_bytes()
    if cached != 'missing':
        cache.upload.parent.mkdir()
        data = {
            'valid': contents,
            'truncated': contents[:10],
            'wrong': b'x' * len(contents)
        }[cached]
        cache.upload.write_bytes(data)
        os.utime(cache.upload, ns=(1_000_000_000, 1_000_000_000))
    directory, digest = wheel_utils.build_sky_wheel()
    assert (directory, digest) == (cache.upload.parent, cache.digest)
    assert cache.upload.read_bytes() == contents
    if cached == 'valid':
        assert cache.upload.stat().st_mtime_ns == 1_000_000_000


@pytest.mark.parametrize('copy_fails', [False, True])
def test_build_wheels_publication_preserves_concurrent_reader(
        tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch,
        copy_fails: bool) -> None:
    cache = _cached_wheel(tmp_path, monkeypatch)
    cache.upload.parent.mkdir()
    previous = b'previous cached bytes'
    cache.upload.write_bytes(previous)
    copying, resume = threading.Event(), threading.Event()
    real_copy = shutil.copy

    def paused_copy(source: pathlib.Path, destination: pathlib.Path) -> str:
        target = destination
        if destination.is_dir():
            target = destination / source.name
        target.write_bytes(source.read_bytes()[:10])
        copying.set()
        assert resume.wait(timeout=10)
        if copy_fails:
            raise OSError('interrupted copy')
        return real_copy(str(source), str(destination))

    # Pause external file I/O halfway through publication. A reader must keep
    # its original bytes both during the copy and after the atomic replacement.
    with cache.upload.open(
            'rb') as reader, concurrent.futures.ThreadPoolExecutor(
                max_workers=1) as executor:
        with monkeypatch.context() as patch:
            patch.setattr(shutil, 'copy', paused_copy)
            future = executor.submit(wheel_utils.build_sky_wheel)
            try:
                assert copying.wait(timeout=10)
                assert cache.upload.read_bytes() == previous
                assert list(cache.upload.parent.iterdir()) == [cache.upload]
            finally:
                resume.set()
            if copy_fails:
                with pytest.raises(OSError, match='interrupted copy'):
                    future.result(timeout=10)
            else:
                future.result(timeout=10)
        assert reader.read() == previous
    assert list(cache.upload.parent.parent.iterdir()) == [cache.upload.parent]
    expected = previous if copy_fails else cache.source.read_bytes()
    assert cache.upload.read_bytes() == expected
    # Retry repairs an interrupted copy without a partial upload or held lock.
    wheel_utils.build_sky_wheel()
    assert cache.upload.read_bytes() == cache.source.read_bytes()


def test_build_wheels():
    shutil.rmtree(wheel_utils.WHEEL_DIR, ignore_errors=True)
    start = time.time()
    wheel_path, _ = wheel_utils.build_sky_wheel()
    assert wheel_path.exists()
    duration = time.time() - start

    start = time.time()
    wheel_path, _ = wheel_utils.build_sky_wheel()
    assert wheel_path.exists()
    duration_cached = time.time() - start

    assert duration_cached < duration

    # simulate uncleaned symlinks due to interruption
    shutil.rmtree(wheel_utils.WHEEL_DIR, ignore_errors=True)
    wheel_utils.WHEEL_DIR.mkdir()
    (wheel_utils.WHEEL_DIR / 'sky').symlink_to(wheel_utils.SKY_PACKAGE_PATH,
                                               target_is_directory=True)
    for root, _, _ in os.walk(str(wheel_utils.WHEEL_DIR)):
        # set file date to 1970-01-01 00:00 UTC
        os.utime(root, (0, 0))
    wheel_path, _ = wheel_utils.build_sky_wheel()
    assert wheel_path.exists()

    shutil.rmtree(wheel_utils.WHEEL_DIR, ignore_errors=True)


def test_pip_missing_uv_environment():
    """Test error handling when pip module is not found in UV environment."""
    with mock.patch('subprocess.run') as mock_run:
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1,
            cmd=[sys.executable, '-m', 'pip'],
            stderr='/path/to/python: No module named pip')

        with mock.patch('shutil.which') as mock_which:
            # Simulate UV is available
            mock_which.return_value = '/usr/bin/uv'

            with pytest.raises(RuntimeError) as exc_info:
                wheel_utils._build_sky_wheel()

            error_msg = str(exc_info.value)
            assert 'pip module not found' in error_msg
            assert 'Since you have UV installed' in error_msg
            assert 'uv pip install pip' in error_msg


def test_pip_missing_conda_environment():
    """Test error handling when pip module is not found in conda environment."""
    with mock.patch('subprocess.run') as mock_run:
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1,
            cmd=[sys.executable, '-m', 'pip'],
            stderr='/path/to/python: No module named pip')

        with mock.patch('shutil.which') as mock_which:

            def which_side_effect(cmd):
                if cmd == 'uv':
                    return None
                elif cmd == 'conda':
                    return '/usr/bin/conda'
                return None

            mock_which.side_effect = which_side_effect

            with pytest.raises(RuntimeError) as exc_info:
                wheel_utils._build_sky_wheel()

            error_msg = str(exc_info.value)
            assert 'pip module not found' in error_msg
            assert 'Since you have conda installed' in error_msg
            assert 'conda install pip' in error_msg


def test_pip_missing_no_package_manager():
    """Test error handling when pip is missing with no known package manager."""
    with mock.patch('subprocess.run') as mock_run:
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1,
            cmd=[sys.executable, '-m', 'pip'],
            stderr='/path/to/python: No module named pip')

        with mock.patch('shutil.which') as mock_which:
            mock_which.return_value = None

            with pytest.raises(RuntimeError) as exc_info:
                wheel_utils._build_sky_wheel()

            error_msg = str(exc_info.value)
            assert 'pip module not found' in error_msg
            assert 'Please install pip for your Python environment' in error_msg
            assert sys.executable in error_msg


def test_pip_command_other_failure():
    """Test error handling when pip command fails for non-module reasons."""
    with mock.patch('subprocess.run') as mock_run:
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1,
            cmd=[sys.executable, '-m', 'pip', 'wheel'],
            stderr=
            'ERROR: Directory /tmp/something is not installable. Neither setup.py nor pyproject.toml found.'
        )

        with pytest.raises(RuntimeError) as exc_info:
            wheel_utils._build_sky_wheel()

        error_msg = str(exc_info.value)
        assert 'pip wheel command failed' in error_msg
        assert 'Directory /tmp/something is not installable' in error_msg


def test_python_executable_not_found():
    """Test error handling when Python executable is not found (rare case)."""
    with mock.patch('subprocess.run') as mock_run:
        mock_run.side_effect = FileNotFoundError(
            "[Errno 2] No such file or directory: '/nonexistent/python'")

        with pytest.raises(RuntimeError) as exc_info:
            wheel_utils._build_sky_wheel()

        error_msg = str(exc_info.value)
        assert 'Python executable not found' in error_msg
        assert sys.executable in error_msg


def test_python_m_pip_usage():
    """Test that we use 'python -m pip' instead of 'pip3'."""
    # This is a simpler test that just verifies the command format
    # The actual wheel building is tested in test_wheels.py

    # Create a minimal mock that captures the subprocess.run call
    with mock.patch('subprocess.run') as mock_run:
        # Make subprocess.run fail with a specific error so we can catch it
        mock_run.side_effect = subprocess.CalledProcessError(
            returncode=1,
            cmd=[sys.executable, '-m', 'pip'],
            stderr='Intentional test failure')

        try:
            wheel_utils._build_sky_wheel()
        except RuntimeError:
            # We expect this to fail, we just want to check the command
            pass

        # Verify that subprocess.run was called with python -m pip
        mock_run.assert_called()
        call_args = mock_run.call_args[0][0]

        # Check the command format
        assert call_args[0] == sys.executable
        assert call_args[1:3] == ['-m', 'pip']
        assert 'wheel' in call_args
        assert '--no-deps' in call_args

        # Verify we're NOT using pip3
        assert 'pip3' not in call_args


def test_wheel_build_reproducible():
    """Test that wheel builds are reproducible across separate processes.

    PYTHONHASHSEED is randomized per-process, so without the fix (setting
    SOURCE_DATE_EPOCH and PYTHONHASHSEED in the pip subprocess env), two
    separate processes building the same source can produce different wheel
    hashes due to non-deterministic metadata ordering and zip timestamps.

    We simulate this by running each build in a separate subprocess,
    just like different API server replicas would. Each subprocess gets
    a naturally randomized PYTHONHASHSEED.
    """
    build_script = (
        'import shutil, os; '
        'from sky.backends import wheel_utils; '
        'shutil.rmtree(str(wheel_utils.WHEEL_DIR), ignore_errors=True); '
        '_, h = wheel_utils.build_sky_wheel(); '
        'print(h)')

    try:
        result1 = subprocess.run([sys.executable, '-c', build_script],
                                 capture_output=True,
                                 text=True,
                                 check=True)
        hash1 = result1.stdout.strip().splitlines()[-1]

        result2 = subprocess.run([sys.executable, '-c', build_script],
                                 capture_output=True,
                                 text=True,
                                 check=True)
        hash2 = result2.stdout.strip().splitlines()[-1]

        assert hash1 == hash2, (
            f'Wheel build is not reproducible across processes: '
            f'{hash1} != {hash2}. '
            'Check that SOURCE_DATE_EPOCH and PYTHONHASHSEED are set in the '
            'pip wheel subprocess environment in _build_sky_wheel().')
    finally:
        shutil.rmtree(wheel_utils.WHEEL_DIR, ignore_errors=True)
