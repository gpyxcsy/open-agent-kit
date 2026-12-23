"""Run maintenance with a process heartbeat and bounded shutdown."""
import logging
import os
from pathlib import Path
import signal
import subprocess
import sys
from threading import Event
import time


def run_loop(command, interval, heartbeat, stop, poll_seconds=1):
    heartbeat = Path(heartbeat)
    heartbeat.touch()
    while not stop.is_set():
        child = subprocess.Popen(command)
        try:
            while child.poll() is None and not stop.is_set():
                heartbeat.touch()
                stop.wait(poll_seconds)
            if stop.is_set() and child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            if child.returncode:
                logging.error('Maintenance exited with status %s', child.returncode)
        finally:
            heartbeat.touch()
        deadline = time.monotonic() + interval
        while not stop.is_set() and time.monotonic() < deadline:
            heartbeat.touch()
            stop.wait(min(poll_seconds, max(0, deadline - time.monotonic())))


def main():
    stop = Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stop.set())
    run_loop([sys.executable, '-m', 'admin_panel.maintenance'],
             max(1, int(os.getenv('OAK_MAINTENANCE_INTERVAL_SEC', '86400'))),
             '/tmp/maintenance.heartbeat', stop)


if __name__ == '__main__':
    main()
