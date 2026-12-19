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


class CuratedModelsTest(unittest.TestCase):
    def test_default_model_is_in_curated_list(self):
        import inference

        self.assertIn(inference.DEFAULT_MODEL, inference.CURATED_MODELS)
        self.assertGreaterEqual(len(inference.CURATED_MODELS), 3)

    def test_model_from_env_uses_override_or_default(self):
        import inference

        self.assertEqual(inference.model_from_env({}), inference.DEFAULT_MODEL)
        self.assertEqual(inference.model_from_env({"INFERENCE_MODEL": "  "}), inference.DEFAULT_MODEL)
        self.assertEqual(inference.model_from_env({"INFERENCE_MODEL": " mlx-community/Qwen2.5-7B-Instruct-4bit "}), "mlx-community/Qwen2.5-7B-Instruct-4bit")

    def test_status_reports_model_state(self):
        import inference

        rt = inference.LocalInferenceRuntime(enabled=True, model="mlx-community/Qwen2.5-7B-Instruct-4bit")
        st = rt.status()
        self.assertTrue(st["enabled"])
        self.assertEqual(st["model"], "mlx-community/Qwen2.5-7B-Instruct-4bit")
        self.assertFalse(st["loaded"])
        self.assertFalse(st["loading"])
        self.assertIsNone(st["error"])
        self.assertIn("mlx-community/Qwen2.5-3B-Instruct-4bit", st["models"])


class VoiceSettingsTest(unittest.TestCase):
    def test_resolve_voice_validates_and_falls_back(self):
        import voice_settings as vs

        self.assertEqual(vs.resolve_voice("bm_george"), "bm_george")
        self.assertEqual(vs.resolve_voice("not-a-voice"), vs.DEFAULT_VOICE)
        self.assertEqual(vs.resolve_voice(None), vs.DEFAULT_VOICE)
        self.assertIn("bm_george", vs.VALID_VOICE_IDS)

    def test_resolve_speed_clamps(self):
        import voice_settings as vs

        self.assertEqual(vs.resolve_speed(1.1), 1.1)
        self.assertEqual(vs.resolve_speed(5), vs.SPEED_MAX)
        self.assertEqual(vs.resolve_speed(0.1), vs.SPEED_MIN)
        self.assertEqual(vs.resolve_speed("nope"), vs.SPEED_DEFAULT)

    def test_resolve_language_is_english_only(self):
        import voice_settings as vs

        self.assertEqual(vs.resolve_language("en"), "en")
        self.assertEqual(vs.resolve_language("fr"), "en")
        self.assertEqual(vs.SUPPORTED_LANGUAGES, ["en"])

    def test_config_from_env(self):
        import voice_settings as vs

        cfg = vs.config_from_env({"KOKORO_VOICE": "bm_george", "KOKORO_SPEED": "1.2"})
        self.assertEqual(cfg, {"voice": "bm_george", "speed": 1.2, "language": "en"})
        self.assertEqual(vs.config_from_env({})["voice"], "af_heart")


class GroundedRoutingTests(unittest.TestCase):
    def test_parse_route_json_keeps_alternatives(self):
        raw = (
            '{"intent":"my_work","args":{},"confidence":0.8,"reason":"x",'
            '"alternatives":[{"intent":"review_queue","args":{"all":false},"confidence":0.6,"reason":"y"},{"intent":"bad"}]}'
        )
        r = parse_route_json(raw)
        self.assertEqual(len(r["alternatives"]), 2)
        self.assertEqual(r["alternatives"][0]["intent"], "review_queue")
        self.assertAlmostEqual(r["alternatives"][0]["confidence"], 0.6)
        self.assertNotIn("alternatives", parse_route_json('{"intent":"my_work","confidence":0.8}'))

    def test_prompts_cover_conversational_intents(self):
        import inference

        for word in ("clarify", "repeat", "propose_decision", "alternatives", "offer"):
            self.assertIn(word, inference.ROUTE_SYSTEM_PROMPT + inference.RESPOND_SYSTEM_PROMPT)

    def test_respond_forwards_only_the_offer(self):
        import asyncio
        import inference

        captured = {}

        class FakeRuntime(inference.LocalInferenceRuntime):
            async def _chat(self, messages, max_tokens):
                captured["payload"] = messages[1]["content"]
                return "A natural reply."

        rt = FakeRuntime(enabled=True)
        out = asyncio.run(
            rt.respond(
                utterance="what now",
                intent="my_work",
                template_speech="draft",
                detail="",
                state={},
                offer="Want me to go through the first one?",
            )
        )
        self.assertEqual(out["speech"], "A natural reply.")
        self.assertIn('"offer": "Want me to go through the first one?"', captured["payload"])
        self.assertNotIn("suggestions", captured["payload"])


class Gemma4ChannelTests(unittest.TestCase):
    def test_strips_thought_channel_from_route_and_speech(self):
        raw = '<|channel>thought\nThinking about it...<channel|>{"intent":"propose_decision","args":{"decision":"approved"},"confidence":0.85}'
        r = parse_route_json(raw)
        self.assertEqual(r["intent"], "propose_decision")
        self.assertEqual(r["args"]["decision"], "approved")
        self.assertEqual(clean_spoken_text("<|channel>thought\nhmm<channel|>You have two things waiting."), "You have two things waiting.")
        with self.assertRaises(ValueError):
            parse_route_json("<|channel>thought\nstill thinking, no answer yet")
        with self.assertRaises(ValueError):
            clean_spoken_text("<|channel>thought\nstill thinking, no answer yet")

    def test_gemma4_variants_are_curated(self):
        import inference

        self.assertIn("mlx-community/gemma-4-12B-it-OptiQ-4bit", inference.CURATED_MODELS)
        self.assertIn("mlx-community/gemma-4-e2b-it-4bit", inference.CURATED_MODELS)


class SummarizeTests(unittest.TestCase):
    def test_parse_summary_json(self):
        from inference import parse_summary_json

        r = parse_summary_json('```json\n{"summary":"A short brief.","points":["One","Two","Three","Four"]}\n```')
        self.assertEqual(r["summary"], "A short brief.")
        self.assertEqual(r["points"], ["One", "Two", "Three"])
        for raw in ["", "no json", '{"summary":"x"}', '{"points":["x"]}']:
            with self.assertRaises(ValueError):
                parse_summary_json(raw)

    def test_summarize_prompt_present(self):
        import inference

        self.assertIn("points", inference.SUMMARIZE_SYSTEM_PROMPT)
        self.assertIn("summary", inference.SUMMARIZE_SYSTEM_PROMPT)
