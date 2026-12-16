#!/usr/bin/env python3
"""Unit checks for voice/inference.py parsing/cleaning (no model needed)."""

import unittest

from inference import clean_spoken_text, parse_route_json


class ParseRouteJsonTests(unittest.TestCase):
    def test_plain_json(self):
        r = parse_route_json('{"intent":"my_work","args":{"all":true},"confidence":0.9,"reason":"asks for work"}')
        self.assertEqual(r["intent"], "my_work")
        self.assertEqual(r["args"], {"all": True})
        self.assertAlmostEqual(r["confidence"], 0.9)

    def test_fenced_json_with_chatter(self):
        raw = '```json\n{"intent":"switch_product","args":{"query":"Codeplans API"},"confidence":0.8}\n```'
        r = parse_route_json(raw)
        self.assertEqual(r["intent"], "switch_product")
        self.assertEqual(r["args"]["query"], "Codeplans API")

    def test_confidence_is_clamped(self):
        self.assertEqual(parse_route_json('{"intent":"my_work","confidence":5}')["confidence"], 1.0)
        self.assertEqual(parse_route_json('{"intent":"my_work","confidence":-2}')["confidence"], 0.0)

    def test_bad_replies_raise(self):
        for raw in ["", "no json here", "[1,2,3]", '{"args":{}}']:
            with self.assertRaises(ValueError):
                parse_route_json(raw)


class CleanSpokenTextTests(unittest.TestCase):
    def test_strips_markdown_and_quotes(self):
        self.assertEqual(clean_spoken_text("**You have 2 things waiting.**"), "You have 2 things waiting.")
        self.assertEqual(clean_spoken_text('"Nice and short."'), "Nice and short.")
        self.assertEqual(clean_spoken_text("# Heading\n- first item"), "Heading first item")

    def test_rejects_structured_or_long(self):
        for raw in ['{"speech":"x"}', "[1,2]", "", "   ", "x" * 700]:
            with self.assertRaises(ValueError):
                clean_spoken_text(raw)


if __name__ == "__main__":
    unittest.main()
