"""Backward-compatible alias forwarding QQ console calls to universal channel_hub."""
from .channel_hub import MAX_FRAME, OPERATIONS, channel_console_call


def qq_console_call(operation, arguments):
    return channel_console_call(operation, arguments)
