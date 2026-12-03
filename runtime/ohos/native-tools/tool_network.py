"""HTTPS client for the job's private DSH host channel."""
import base64
import io
import json
import os
import socket
import struct
import threading


MAX_FRAME = 12 * 1024 * 1024


class NativeHttpsChannel:
    def __init__(self, fd):
        self.socket = socket.socket(fileno=os.dup(fd))
        self.socket.settimeout(35)
        self.lock = threading.Lock()

    def close(self):
        self.socket.close()

    def _read(self, size):
        data = bytearray(size)
        view = memoryview(data)
        while view:
            part = self.socket.recv_into(view)
            if not part:
                raise OSError('ERR_OHOS_NATIVE_NETWORK_CLOSED')
            view = view[part:]
        return data

    def request(self, url, method='GET', headers=None, body=None):
        fields = {'url': url, 'method': method, 'headers': headers or {}}
        if body is not None:
            fields['body'] = base64.b64encode(body).decode('ascii')
        data = json.dumps(fields, ensure_ascii=False).encode('utf-8')
        if len(data) > MAX_FRAME:
            raise OSError('ERR_OHOS_NATIVE_NETWORK_LIMIT')
        with self.lock:
            try:
                self.socket.sendall(struct.pack('!I', len(data)))
                self.socket.sendall(data)
                size, = struct.unpack('!I', self._read(4))
                if not 0 < size <= MAX_FRAME:
                    raise OSError('ERR_OHOS_NATIVE_NETWORK_LIMIT')
                result = json.loads(self._read(size))
            except (OSError, ValueError):
                # A partial request or response cannot safely share the next frame.
                self.close()
                raise
        if 'error' in result:
            raise OSError(result['error'])
        result['body'] = base64.b64decode(result['body'], validate=True)
        return result


def mount_requests(session, channel):
    import requests
    from urllib3.response import HTTPResponse

    class JobHttpsAdapter(requests.adapters.BaseAdapter):
        def send(self, request, stream=False, timeout=None, verify=True, cert=None, proxies=None):
            if verify is not True or cert or proxies:
                raise requests.exceptions.RequestException('ERR_OHOS_NATIVE_NETWORK_DENIED')
            # Host, content length and hop-by-hop headers are rebuilt by the broker.
            automatic = {'host', 'connection', 'content-length', 'accept-encoding'}
            headers = {name: value for name, value in request.headers.items() if name.lower() not in automatic}
            body = request.body
            if isinstance(body, str):
                body = body.encode('utf-8')
            if body is not None and not isinstance(body, (bytes, bytearray)):
                raise requests.exceptions.RequestException('ERR_OHOS_NATIVE_NETWORK_LIMIT')
            try:
                result = channel.request(request.url, request.method, headers, body)
            except OSError as error:
                raise requests.exceptions.ConnectionError(str(error), request=request) from error
            response = requests.Response()
            response.url = request.url
            response.request = request
            response.status_code = result['status']
            response.headers = requests.structures.CaseInsensitiveDict(result['headers'])
            response.encoding = requests.utils.get_encoding_from_headers(response.headers)
            response.raw = HTTPResponse(body=io.BytesIO(result['body']), headers=result['headers'],
                                        status=result['status'], preload_content=False)
            response.connection = self
            return response

        def close(self):
            # The channel belongs to the job, which may have multiple sessions.
            pass

    session.trust_env = False
    adapter = JobHttpsAdapter()
    session.mount('https://', adapter)
    # The broker also rejects HTTP redirects and prevents a direct fallback.
    session.mount('http://', adapter)
    return session


def configure_requests(fd):
    """Initialize the default requests client inside one disposable job."""
    import requests

    channel = NativeHttpsChannel(fd)
    original = requests.sessions.Session

    class JobSession(original):
        def __init__(self):
            super().__init__()
            mount_requests(self, channel)

    requests.sessions.Session = JobSession
    requests.Session = JobSession
