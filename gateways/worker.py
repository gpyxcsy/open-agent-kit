"""Run a deployment-supplied verified event adapter for Feishu or Tieba."""
import argparse
import importlib
import os
from pathlib import Path
import shlex
from threading import Event, Thread

from mcp_hub.channel_memory import ChannelMemoryEngine, OpenAICompatModel
from mcp_hub.mcp_server import build_service
from .base import DSHRunner, Gateway
from .feishu_bridge import FeishuBridge
from .tieba_bridge import TiebaBridge


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('channel', choices=('feishu', 'tieba'))
    args = parser.parse_args()
    factory = os.environ.get(f'OAK_{args.channel.upper()}_ADAPTER', '')
    module, separator, attribute = factory.partition(':')
    if not separator or not module or not attribute:
        parser.error(f'Configure OAK_{args.channel.upper()}_ADAPTER as module:factory')
    adapter = getattr(importlib.import_module(module), attribute)()
    root = Path(os.getenv('OAK_DATA_DIR', 'data')).resolve()
    repository = Path(__file__).resolve().parents[1]
    bundle = repository / 'dsh-bundle/open-agent-kit'
    command = shlex.split(os.getenv('OAK_DSH_COMMAND', 'dsh'))
    command.extend(['--profile', 'sdk-minimal', '--patch', str(repository / 'deploy/vm2-dsh/sdk.patch.yml'),
                    '--patch', str(bundle / 'cordis.patch.yml'), '--patch', str(bundle / 'no-web.patch.yml')])
    service = build_service(root)
    channel_memory = None
    stop_extract = Event()
    extract_thread = None
    try:
        def switches():
            return {**service.config_store.get_config(), **service.runtime_switches()}
        if os.getenv('OAK_CHANNEL_MEMORY') == '1' and args.channel != 'tieba':
            channel_ask = OpenAICompatModel.from_env()
            channel_memory = ChannelMemoryEngine(root / 'channel_memory.sqlite', service, ask=channel_ask)
            check_sec = max(5, int(os.getenv('OAK_CHANNEL_EXTRACT_CHECK_SEC', '30')))

            def _extract_loop():
                while not stop_extract.wait(check_sec):
                    try:
                        channel_memory.extract()
                    except Exception:
                        pass

            extract_thread = Thread(target=_extract_loop, daemon=True)
            extract_thread.start()
        gateway = Gateway(switches, DSHRunner(command, provider=os.getenv('OAK_DSH_PROVIDER', 'deepseek-official'), home=root / 'sdk'),
                          channel_memory=channel_memory)
        if args.channel == 'feishu':
            bridge = FeishuBridge(gateway, root / 'feishu', adapter.download,
                                  approve=getattr(adapter, 'approve', None),
                                  authorizer=service.config_store.is_channel_authorized,
                                  channel_memory=channel_memory)
            adapter.run(bridge.handle)
        else:
            bridge = TiebaBridge(gateway, service.config_store, adapter.fetch_thread, adapter.post_reply,
                                 cooldown_seconds=int(os.getenv('OAK_TIEBA_COOLDOWN', '300')),
                                 daily_limit=int(os.getenv('OAK_TIEBA_DAILY_LIMIT', '10')))
            adapter.run(bridge.handle, bridge.publish_approved)
    finally:
        stop_extract.set()
        if extract_thread is not None:
            extract_thread.join(timeout=2)
        if channel_memory is not None:
            channel_memory.close()
        service.memory.close()


if __name__ == '__main__':
    main()
