"""Client for the VM-1 Mem0-compatible HTTP service."""
import json
from urllib.parse import urlencode
from urllib.request import Request, urlopen


class Mem0HTTPClient:
    def __init__(self, base_url, token=None, *, timeout=30):
        self.base_url, self.token, self.timeout = base_url.rstrip('/'), token, timeout

    def _request(self, method, path, body=None):
        headers = {'Content-Type': 'application/json'}
        if self.token:
            headers['Authorization'] = 'Bearer ' + self.token
        data = None if body is None else json.dumps(body).encode()
        with urlopen(Request(self.base_url + path, data=data, method=method, headers=headers), timeout=self.timeout) as response:
            return json.load(response)

    def get_all(self, *, user_id, limit):
        return self._request('GET', '/memories?' + urlencode({'user_id': user_id, 'limit': limit}))

    def add(self, content, *, user_id, infer, metadata):
        return self._request('POST', '/memories', {'content': content, 'user_id': user_id, 'infer': infer, 'metadata': metadata})

    def search(self, query, *, user_id, limit):
        return self._request('POST', '/search', {'query': query, 'user_id': user_id, 'limit': limit})

    def delete(self, memory_id):
        return self._request('DELETE', '/memories/' + memory_id)

    def update(self, memory_id, content):
        return self._request('PUT', '/memories/' + memory_id, {'content': content})
