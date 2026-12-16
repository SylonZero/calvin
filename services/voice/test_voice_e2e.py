#!/usr/bin/env python3
"""Headless end-to-end check of the Pipecat speech service.

Synthesizes an utterance with macOS `say`, converts it to 16 kHz mono PCM16
with ffmpeg, streams it over the voice WebSocket in real time (as the browser
does), and reports the transcript / assistant result / TTS audio that come back.

Usage:
  .venv/bin/python test_voice_e2e.py --say "What's on my plate?" --user alex-chen
  .venv/bin/python test_voice_e2e.py --say "Switch to Codeplans API" --expect "Codeplans API"
  .venv/bin/python test_voice_e2e.py --say "Hello" --voice Samantha --timeout 180

Env: VOICE_PORT (default 4180), NODE_URL (default http://localhost:4177)
"""

import argparse
import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx
from websockets.asyncio.client import connect

VOICE_PORT = int(os.environ.get("VOICE_PORT", "4180"))
NODE_URL = os.environ.get("NODE_URL", "http://localhost:4177").rstrip("/")
SAMPLE_RATE = 16000
BYTES_PER_SEC = SAMPLE_RATE * 2
CHUNK_BYTES = int(BYTES_PER_SEC * 0.04)  # 40 ms


def synth_pcm(text: str, voice: str, out_pcm: Path) -> bytes:
    aiff = out_pcm.with_suffix(".aiff")
    subprocess.run(["say", "-v", voice, "-o", str(aiff), text], check=True)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(aiff), "-ar", str(SAMPLE_RATE), "-ac", "1", "-f", "s16le", str(out_pcm)],
        check=True,
    )
    return out_pcm.read_bytes()


async def run(args) -> int:
    session = httpx.post(f"{NODE_URL}/api/session", json={"userId": args.user}, timeout=20.0)
    session.raise_for_status()
    session_id = session.json()["sessionId"]
    print(f"[session] {args.user} → {session_id}")

    pcm_path = Path(args.pcm_out)
    silence = b"\x00" * 3200  # 100 ms

    events: list[dict] = []
    out_audio = bytearray()
    turns: list[dict] = []
    done = asyncio.Event()

    ws_url = f"ws://localhost:{VOICE_PORT}/ws?sessionId={session_id}"
    async with connect(ws_url, max_size=None) as ws:

        async def receiver():
            try:
                async for msg in ws:
                    if isinstance(msg, str):
                        ev = json.loads(msg)
                        events.append(ev)
                        summary = json.dumps(ev, ensure_ascii=False)
                        print(f"[event] {summary[:240]}")
                        if ev.get("type") in ("assistant", "error"):
                            done.set()
                    else:
                        out_audio.extend(msg)
            except Exception as e:  # noqa: BLE001
                if not done.is_set():
                    print(f"[receiver] ended: {type(e).__name__}: {e}")

        recv_task = asyncio.create_task(receiver())

        for turn_index, say in enumerate(args.say):
            done.clear()
            audio = synth_pcm(say, args.voice, pcm_path)
            print(f"[input {turn_index + 1}] '{say}' → {len(audio) / BYTES_PER_SEC:.2f}s of 16 kHz PCM")
            # 0.4s lead-in, the utterance, 1.8s tail so VAD ends the turn
            stream = silence * 4 + audio + silence * 18
            started = time.monotonic()
            for i in range(0, len(stream), CHUNK_BYTES):
                await ws.send(stream[i : i + CHUNK_BYTES])
                await asyncio.sleep(0.04)
            try:
                await asyncio.wait_for(done.wait(), timeout=args.timeout)
                # let TTS audio finish arriving
                await asyncio.sleep(args.tail_wait)
            except asyncio.TimeoutError:
                print(f"[timeout] no assistant/error event within {args.timeout}s")
            turns.append({"say": say, "elapsed": time.monotonic() - started})
        recv_task.cancel()

    Path(args.audio_out).write_bytes(bytes(out_audio))
    print(f"[output] TTS audio: {len(out_audio)} bytes ({len(out_audio) / (24000 * 2):.2f}s at 24 kHz) → {args.audio_out}")

    transcripts = [e for e in events if e.get("type") == "transcript"]
    assistants = [e for e in events if e.get("type") == "assistant"]
    errors = [e for e in events if e.get("type") == "error"]
    ok = bool(len(transcripts) == len(args.say) and len(assistants) == len(args.say) and out_audio and not errors)
    if args.expect:
        speech = assistants[-1]["result"].get("speech", "") if assistants else ""
        if args.expect.lower() not in speech.lower():
            print(f"[assert] expected '{args.expect}' in last assistant speech: {speech!r}")
            ok = False
    print(f"[result] {'PASS' if ok else 'FAIL'} — turns={len(args.say)} transcripts={len(transcripts)} assistants={len(assistants)} errors={len(errors)}")
    return 0 if ok else 1


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--say", action="append", default=None, help="utterance to speak; repeat for multi-turn")
    p.add_argument("--user", default="alex-chen")
    p.add_argument("--voice", default="Samantha", help="macOS `say` voice")
    p.add_argument("--expect", default=None, help="substring expected in the assistant's speech")
    p.add_argument("--timeout", type=float, default=120.0)
    p.add_argument("--tail-wait", type=float, default=4.0)
    p.add_argument("--pcm-out", default="/tmp/voice_e2e_in.pcm")
    p.add_argument("--audio-out", default="/tmp/voice_e2e_out.pcm")
    args = p.parse_args()
    if not args.say:
        args.say = ["What's on my plate?"]
    sys.exit(asyncio.run(run(args)))


if __name__ == "__main__":
    main()
