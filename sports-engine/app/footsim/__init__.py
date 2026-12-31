"""Football match simulator.

Compiling the kernel needs about 360 MB, running it about 120 MB. So it is compiled once while the server is being built
(python -m app.build_sim) and only loaded afterwards. For the compiled files to be accepted at run time, the settings
below must be identical in both steps, and must be set before numba is imported.
"""
import os
from pathlib import Path

CACHE_DIR = Path(os.environ.setdefault("NUMBA_CACHE_DIR", str(Path(__file__).resolve().parents[2] / ".numba_cache")))
# The build machine and the server can have different processors.
os.environ.setdefault("NUMBA_CPU_NAME", "generic")
READY = CACHE_DIR / "READY"


def pin_source_time():
    """numba rejects compiled files when engine.py has another modification time, which copying a build can change."""
    f = Path(__file__).with_name("engine.py")
    try:
        if f.stat().st_mtime != 1_700_000_000:
            os.utime(f, (1_700_000_000, 1_700_000_000))
    except OSError:
        pass


pin_source_time()

from .constants import *  # noqa: E402,F401,F403
