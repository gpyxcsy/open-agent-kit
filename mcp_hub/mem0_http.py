"""Client for the VM-1 Mem0-compatible HTTP service."""
import json
from time import monotonic
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


class Mem0HTTPClient:
    def __init__(self, base_url, token=None, *, timeout=30, search_timeout=None):
        self.base_url, self.token, self.timeout = base_url.rstrip('/'), token, timeout
        self.search_timeout = timeout if search_timeout is None else search_timeout

    def _request(self, method, path, body=None, *, timeout=None):
        headers = {'Content-Type': 'application/json'}
        if self.token:
            headers['Authorization'] = 'Bearer ' + self.token
        data = None if body is None else json.dumps(body).encode()
        with urlopen(Request(self.base_url + path, data=data, method=method, headers=headers),
                     timeout=self.timeout if timeout is None else timeout) as response:
            return json.load(response)

    def get_all(self, *, user_id, limit):
        return self._request('GET', '/memories?' + urlencode({'user_id': user_id, 'limit': limit}))

    def add(self, content, *, user_id, infer, metadata):
        return self._request('POST', '/memories', {'content': content, 'user_id': user_id, 'infer': infer, 'metadata': metadata})

    def search(self, query, *, user_id, limit):
        started = monotonic()
        body = {'query': query, 'user_id': user_id, 'limit': min(limit, 75)}
        try:
            return self._request('POST', '/search', body, timeout=self.search_timeout)
        except HTTPError as error:
            # VM-1 releases with a 25-result schema can still serve the semantic route.
            remaining = self.search_timeout - (monotonic() - started)
            if error.code != 422 or limit <= 25 or remaining <= 0:
                raise
            error.close()
            return self._request('POST', '/search', {**body, 'limit': 25}, timeout=remaining)

    def delete(self, memory_id):
        return self._request('DELETE', '/memories/' + memory_id)

    def update(self, memory_id, content):
        return self._request('PUT', '/memories/' + memory_id, {'content': content})
