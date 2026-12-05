"""Record the DSH 0.2.2-rc.5 startup URL without writing it to the journal."""

import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit


STARTUP_URL = re.compile(rb'^dsh web: (https?://[^\s]+)\s*$')


def write_private(path, value):
    # mkstemp uses an exclusive, owner-only file. Replace the published value atomically.
    fd, temp_name = tempfile.mkstemp(dir=path.parent, prefix='.web-launch-')
    temp = Path(temp_name)
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(value + b'\n')
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def main(argv):
    if not argv or not os.getenv('DSH_HOME'):
        print('DSH launch capture requires a command and DSH_HOME.', file=sys.stderr)
        return 2
    path = Path(os.getenv('OAK_DSH_LAUNCH_URL_FILE') or Path(os.environ['DSH_HOME']) / 'web-launch-url')
    try:
        path.unlink(missing_ok=True)
        if argv == ['--cleanup']:
            return 0
        # systemd's default control-group shutdown signals both wrapper and child.
        with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
            captured = False
            for line in process.stdout:
                if match := STARTUP_URL.fullmatch(line):
                    try:
                        value = match[1].decode('ascii')
                        parsed = urlsplit(value)
                        if parsed.hostname and parse_qs(parsed.query).get('token'):
                            write_private(path, match[1])
                            captured = True
                    except (OSError, ValueError):
                        print('DSH launch capture failed.', file=sys.stderr, flush=True)
                    continue
                sys.stdout.buffer.write(line)
                sys.stdout.buffer.flush()
            if not captured:
                print('DSH exited without a captured startup URL.', file=sys.stderr)
            return process.wait()
    except OSError:
        print('Could not start DSH launch capture.', file=sys.stderr)
        return 1
    finally:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            print('Could not remove the DSH launch file.', file=sys.stderr)


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
