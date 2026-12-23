"""Offline strict MCP boundary tests: no upstream networking."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('public_mcp', Path(__file__).parent / 'oak-philosophy-bridge/public_mcp.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PublicMcpTests(unittest.TestCase):
    def test_five_strict_schemas(self):
        tools = module.dispatch({'id': 1, 'method': 'tools/list'})['result']['tools']
        self.assertEqual({t['name'] for t in tools}, {'ping', 'smart_rag_query', 'memory_recall', 'memory_remember', 'distill_and_promote', 'tieba_user_history'})
        for tool in tools:
            self.assertFalse(tool['inputSchema']['additionalProperties'])
            self.assertNotIn('requested_user_id', tool['inputSchema']['properties'])

    def test_default_proxy_is_tieba(self):
        self.assertEqual(module.URL, 'http://127.0.0.1:8075/mcp')

    def test_five_tools_allowed(self):
        cases = [('ping', {}), ('smart_rag_query', {'query': '商品'}),
                 ('memory_recall', {'query': '吧友讨论', 'brief': True}),
                 ('memory_remember', {'content': '讨论脉络', 'zone': 'tieba_forum'}),
                 ('distill_and_promote', {'content': '长期观察'}),
                 ('tieba_user_history', {'uids': ['12345', '67890']})]
        for name, args in cases:
            with self.subTest(name=name), patch.object(module, 'forward', return_value={'content': []}) as upstream:
                module.call(name, args)
                self.assertEqual(upstream.call_args[0][0], name)
                self.assertNotIn('requested_user_id', upstream.call_args[0][1])

    def test_query_gets_independent_session(self):
        with patch.object(module, 'forward', return_value={'content': []}) as upstream:
            module.call('smart_rag_query', {'query': '商品'})
        args = upstream.call_args[0][1]
        self.assertEqual(set(args), {'query', 'force', 'session_id'})
        self.assertTrue(args['session_id'].startswith('tieba-forum-'))
        self.assertTrue(args['force'])

    def test_all_identity_injection_rejected(self):
        for name in module.SCHEMAS:
            field = {'query': 'x'} if name in ('smart_rag_query', 'memory_recall') else {'uids': ['123']} if name == 'tieba_user_history' else {'content': 'x'} if name != 'ping' else {}
            for key in ['requested_user_id', 'user_id', 'session_id', 'force', 'url']:
                with self.subTest(name=name, key=key), patch.object(module, 'forward') as upstream:
                    result = module.dispatch({'id': 1, 'method': 'tools/call', 'params': {'name': name, 'arguments': {**field, key: 'owner'}}})
                    self.assertTrue(result['result']['isError'])
                    upstream.assert_not_called()

    def test_invalid_fields_types_limits(self):
        cases = [('unknown', {}), ('ping', []), ('memory_recall', {}),
                 ('memory_recall', {'query': 'x', 'brief': 'true'}),
                 ('memory_remember', {'content': 'x', 'zone': 'qq'}),
                 ('smart_rag_query', {'query': ''}), ('smart_rag_query', {'query': 'x' * 1001}),
                 ('distill_and_promote', {'content': 'x' * 12001}),
                  ('tieba_user_history', {'uids': ['1'] * 21}),
                  ('tieba_user_history', {'uids': ['1'], 'requested_user_id': 'x'})]
        for name, args in cases:
            with self.subTest(name=name, args=str(args)[:80]), patch.object(module, 'forward') as upstream:
                with self.assertRaises(ValueError): module.call(name, args)
                upstream.assert_not_called()

    def test_initialize_and_listing_are_lazy(self):
        with patch.object(module, 'forward') as upstream:
            module.dispatch({'id': 1, 'method': 'initialize'})
            module.dispatch({'id': 2, 'method': 'tools/list'})
            upstream.assert_not_called()

    def test_environment_override(self):
        with patch.dict('os.environ', {'OAK_TIEBA_MCP_URL': 'http://example.invalid/mcp'}):
            other = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(other)
            self.assertEqual(other.URL, 'http://example.invalid/mcp')


if __name__ == '__main__':
    unittest.main(verbosity=2)
