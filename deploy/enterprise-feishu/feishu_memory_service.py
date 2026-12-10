"""Compatibility entry point for the DSH IM memory service."""

from pathlib import Path
import sys

# Also support callers that load this file with spec_from_file_location().
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from im_memory_service import FeishuMemory, IMMemory, main, make_admin, make_http
finally:
    sys.path.pop(0)


if __name__ == '__main__':
    main()
