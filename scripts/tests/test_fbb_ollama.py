#!/usr/bin/env python3
"""Unit tests for scripts/fbb_ollama.py (zero network calls)."""

import os
import sys
import unittest
from unittest.mock import patch

SCRIPTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import fbb_ollama  # noqa: E402


class TestFbbOllama(unittest.TestCase):
    def test_normalize_host_adds_scheme_and_strips_slash(self):
        self.assertEqual(
            fbb_ollama.normalize_host("host.docker.internal:11434/"),
            "http://host.docker.internal:11434",
        )
        self.assertEqual(
            fbb_ollama.normalize_host("https://ollama.example:11434///"),
            "https://ollama.example:11434",
        )

    def test_tier_defaults_for_fast_and_large_models(self):
        self.assertEqual(fbb_ollama.default_num_ctx("qwen3:8b"), 8192)
        self.assertEqual(fbb_ollama.default_keep_alive("qwen3:8b"), "30m")
        self.assertEqual(fbb_ollama.default_num_ctx("qwen3.8:27b"), 16384)
        self.assertEqual(fbb_ollama.default_keep_alive("qwen3.8:27b"), "5m")
        self.assertEqual(fbb_ollama.default_keep_alive("flint:40b"), "5m")

    def test_build_chat_payload_disables_think_by_default(self):
        payload = fbb_ollama.build_chat_payload(
            model="qwen3:8b",
            messages=[{"role": "user", "content": "hi"}],
        )
        self.assertFalse(payload["stream"])
        self.assertFalse(payload["think"])
        self.assertEqual(payload["keep_alive"], "30m")
        self.assertEqual(payload["options"]["num_ctx"], 8192)
        self.assertEqual(payload["options"]["temperature"], 0.2)
        self.assertEqual(payload["options"]["repeat_penalty"], 1.1)
        self.assertNotIn("num_predict", payload["options"])
        self.assertNotIn("format", payload)

    def test_build_chat_payload_respects_overrides_and_format(self):
        payload = fbb_ollama.build_chat_payload(
            model="qwen3.8:27b",
            messages=[{"role": "user", "content": "hi"}],
            think=True,
            num_ctx=32768,
            temperature=0.3,
            keep_alive="3m",
            fmt="json",
        )
        self.assertTrue(payload["think"])
        self.assertEqual(payload["keep_alive"], "3m")
        self.assertEqual(payload["options"]["num_ctx"], 32768)
        self.assertEqual(payload["options"]["temperature"], 0.3)
        self.assertEqual(payload["format"], "json")

    def test_truncate_text_head_tail_preserves_trailing_errors(self):
        raw = "HEADER\n" + ("x" * 200) + "\nFATAL_ERROR_LINE"
        out = fbb_ollama.truncate_text(raw, max_chars=80, head_tail=True)
        self.assertTrue(out.startswith("HEADER"))
        self.assertTrue(out.endswith("FATAL_ERROR_LINE"))
        self.assertIn("[truncated", out)

    def test_call_chat_reads_message_content(self):
        fake_resp = {"message": {"role": "assistant", "content": "  feat: test\n"}}
        with patch.object(fbb_ollama, "http_json", return_value=fake_resp) as mock_http:
            text, _ = fbb_ollama.call_chat(
                host="http://127.0.0.1:11434",
                model="qwen3:8b",
                messages=[{"role": "user", "content": "diff"}],
            )
        self.assertEqual(text, "feat: test")
        method, url, payload = mock_http.call_args.args[:3]
        self.assertEqual(method, "POST")
        self.assertEqual(url, "http://127.0.0.1:11434/api/chat")
        self.assertFalse(payload["think"])
        self.assertNotIn("raw", payload)


if __name__ == "__main__":
    unittest.main()
