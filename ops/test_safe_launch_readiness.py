import io
import json
import unittest
from urllib.error import HTTPError
from unittest.mock import patch

import safe_launch


class SafeLaunchReadinessTest(unittest.TestCase):
    def test_same_port_recovery_requires_http_200_and_explicit_readiness(self):
        # #2253's Dec 17 production /api/ready returned this revision and ok=true.
        commit = 'ac87929a409691adeade86a845156c953fca0389'
        for status, ready, expected in (
            (200, True, commit),
            (202, True, None),
            (206, True, None),
            (200, False, None),
            (200, 1, None),
        ):
            with self.subTest(status=status, ready=ready):
                response = io.BytesIO(json.dumps({'commit': commit, 'ok': ready}).encode())
                response.status = status
                with patch.object(safe_launch.urllib.request, 'build_opener') as opener:
                    opener.return_value.open.return_value = response
                    self.assertEqual(safe_launch.health(3100), expected)
                    opener.return_value.open.assert_called_once_with('http://127.0.0.1:3100/api/ready', timeout=2)

    def test_unavailable_readiness_still_refuses_recovery(self):
        with patch.object(safe_launch.urllib.request, 'build_opener') as opener:
            opener.return_value.open.side_effect = HTTPError(
                'http://127.0.0.1:3100/api/ready', 503, 'Unavailable', None, None,
            )
            self.assertIsNone(safe_launch.health(3100))
