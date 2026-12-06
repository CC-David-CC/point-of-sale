"""Adapter for the isolated test card processor."""
import http.client
import json
import os
from pathlib import Path
import re


def configuration():
    port = os.environ.get('WEBOS_POS_TEST_PROCESSOR_PORT', '')
    credential = os.environ.get('WEBOS_POS_TEST_PROCESSOR_CREDENTIAL', '')
    if not re.fullmatch(r'[0-9]{1,5}', port) or not 1024 <= int(port) <= 65535 or not credential:
        return None
    try:
        secret = Path(credential).read_text(encoding='ascii').strip()
    except (OSError, ValueError):
        return None
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', secret):
        return None
    return int(port), secret


def capture(config, attempt):
    port, secret = config
    body = json.dumps({k: attempt[k] for k in ('id', 'cents', 'currency', 'token')}).encode('ascii')
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
    try:
        connection.request('POST', '/test/captures', body, {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + secret,
            'Idempotency-Key': attempt['id'],
        })
        response = connection.getresponse()
        if response.status != 200:
            return None
        raw = response.read(4097)
        if len(raw) > 4096:
            return None
        result = json.loads(raw)
        if (not isinstance(result, dict) or set(result) != {'id', 'state', 'cents', 'currency', 'reference'}
            or type(result['cents']) is not int
            or (result['id'], result['currency'], result['cents']) != (attempt['id'], attempt['currency'], attempt['cents'])
            or result['state'] not in ('declined', 'captured')
            or not isinstance(result['reference'], str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', result['reference'])):
            return None
        return result
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        connection.close()
