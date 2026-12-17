"""Start only the isolated Tieba Web profile and keep its launch URL off journal."""
import os
from pathlib import Path
import re
import subprocess
import tempfile

home = Path('/var/lib/oak-tieba/dsh')
launch = Path('/run/oak-tieba/launch-url')
credential = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'model.key'
os.environ['OAK_TIEBA_MODEL_KEY'] = credential.read_text().strip()
gemini_cred = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'gemini.key'
if gemini_cred.is_file():
    os.environ['OAK_TIEBA_GEMINI_KEY'] = gemini_cred.read_text().strip()
command = ['/usr/local/bin/dsh', '--profile', 'web', '--patch', '/opt/oak-tieba-philosophy/web.patch.yml',
           '--host', '127.0.0.1', '--port', '3081', '--no-open',
           '--public-url', 'https://portal.example.invalid/tieba-dsh/',
           '--trusted-host', 'portal.example.invalid', '--trusted-host', '127.0.0.1:3081']
launch.unlink(missing_ok=True)
try:
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as child:
        for line in child.stdout:
            match = re.fullmatch(rb'dsh web: (https?://[^\s]+)\s*', line)
            if match:
                fd, path = tempfile.mkstemp(dir=launch.parent, prefix='.launch-')
                with os.fdopen(fd, 'wb') as output:
                    output.write(match[1] + b'\n')
                os.chmod(path, 0o640)
                Path(path).replace(launch)
            else:
                os.write(1, line)
        raise SystemExit(child.wait())
finally:
    launch.unlink(missing_ok=True)
