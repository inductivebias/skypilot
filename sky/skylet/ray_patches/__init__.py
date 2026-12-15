"""Patch Ray modules.

All *.patch files in this directory are generated manually by

  >> diff original new >original.patch

This script applies patches by running the following

  >> patch original original.patch

To get original versions, go to the Ray branch with version:

  sky.constants.SKY_REMOTE_RAY_VERSION

Example workflow:

  >> wget https://raw.githubusercontent.com/ray-project/ray/releases/2.4.0/python/ray/autoscaler/_private/command_runner.py
  >> cp command_runner.py command_runner.py.1

  >> # Make some edits to command_runner.py.1...

  >> diff command_runner.py command_runner.py.1 >command_runner.py.patch

  >> # Inspect command_runner.py.patch.
  >> # Edit this file to include command_runner.py.patch.
"""
import hashlib
import os
import subprocess

from sky.skylet import constants


def _to_absolute(pwd_file):
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), pwd_file)


_PATCH_FILES = (
    'log_monitor.py.patch',
    'worker.py.patch',
    'cli.py.patch',
    'autoscaler.py.patch',
    'command_runner.py.patch',
    'resource_demand_scheduler.py.patch',
    'updater.py.patch',
)


def _compute_patches_digest() -> str:
    hasher = hashlib.sha256()
    hasher.update(constants.SKY_REMOTE_RAY_VERSION.encode('utf-8'))
    for name in _PATCH_FILES:
        hasher.update(name.encode('utf-8'))
        with open(_to_absolute(name), 'rb') as f:
            hasher.update(f.read())
    return hasher.hexdigest()


def _patch_stamp_path(ray_dir: str) -> str:
    return os.path.join(
        ray_dir,
        f'.skypilot_ray_patches_v{constants.SKY_REMOTE_RAY_VERSION}.sha256',
    )


def _run_patch(target_file,
               patch_file,
               version=constants.SKY_REMOTE_RAY_VERSION):
    """Applies a patch if it has not been applied already."""
    # .orig is the original file that is not patched.
    orig_file = os.path.abspath(f'{target_file}-v{version}.orig')
    # Get diff filename by replacing .patch with .diff
    diff_file = patch_file.replace('.patch', '.diff')

    script = f"""\
    which patch >/dev/null 2>&1 || sudo yum install -y patch || true
    if [ ! -f {orig_file} ]; then
        echo Create backup file {orig_file}
        cp {target_file} {orig_file}
    fi
    if which patch >/dev/null 2>&1; then
        # System patch command is available, use it
        # It is ok to patch again from the original file.
        patch {orig_file} -i {patch_file} -o {target_file}
    else
        # System patch command not available, use Python patch library
        echo "System patch command not available, using Python patch library..."
        python -m pip install patch
        # Get target directory
        target_dir="$(dirname {target_file})"
        # Execute python patch command
        echo "Executing python -m patch -d $target_dir {diff_file}"
        python -m patch -d "$target_dir" "{diff_file}"
    fi
    """
    subprocess.run(script, shell=True, check=True)


def patch() -> None:
    # Patch the buggy ray files. This should only be called
    # from an isolated python process, because once imported
    # the python module would persist in the memory.
    import ray  # pylint: disable=import-outside-toplevel

    ray_dir = os.path.dirname(os.path.abspath(ray.__file__))
    stamp_path = _patch_stamp_path(ray_dir)
    expected_digest = _compute_patches_digest()
    targets = (
        ('ray/_private/log_monitor.py', 'log_monitor.py.patch'),
        ('ray/_private/worker.py', 'worker.py.patch'),
        ('ray/dashboard/modules/job/cli.py', 'cli.py.patch'),
        ('ray/autoscaler/_private/autoscaler.py', 'autoscaler.py.patch'),
        ('ray/autoscaler/_private/command_runner.py',
         'command_runner.py.patch'),
        ('ray/autoscaler/_private/resource_demand_scheduler.py',
         'resource_demand_scheduler.py.patch'),
        ('ray/autoscaler/_private/updater.py', 'updater.py.patch'),
    )
    site_packages = os.path.dirname(ray_dir)
    resolved = [
        (os.path.join(site_packages, rel_path), _to_absolute(patch_name))
        for rel_path, patch_name in targets
    ]
    version = constants.SKY_REMOTE_RAY_VERSION
    try:
        if os.path.isfile(stamp_path):
            with open(stamp_path, 'r', encoding='utf-8') as f:
                if f.read().strip() == expected_digest and all(
                        os.path.isfile(f'{target}-v{version}.orig')
                        for target, _ in resolved):
                    return
    except OSError:
        pass

    for target_file, patch_file in resolved:
        _run_patch(target_file, patch_file)

    try:
        tmp_path = f'{stamp_path}.{os.getpid()}.tmp'
        with open(tmp_path, 'w', encoding='utf-8') as f:
            f.write(expected_digest)
        os.replace(tmp_path, stamp_path)
    except OSError:
        pass
