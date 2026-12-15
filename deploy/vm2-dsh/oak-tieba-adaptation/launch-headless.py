"""Run the installed Tieba headless profile under the same isolated home."""
import os
from pathlib import Path
import subprocess
import sys

key = Path(os.environ['CREDENTIALS_DIRECTORY'], 'model.key').read_text().strip()
os.environ['OAK_TIEBA_MODEL_KEY'] = key
gemini_cred = Path(os.environ['CREDENTIALS_DIRECTORY'], 'gemini.key')
if gemini_cred.is_file():
    os.environ['OAK_TIEBA_GEMINI_KEY'] = gemini_cred.read_text().strip()
os.environ['TIEBA_DUTY_NO_SCHEDULE'] = '1'
raise SystemExit(subprocess.call(['/usr/local/bin/dsh', '--profile', 'headless', *sys.argv[1:]]))
