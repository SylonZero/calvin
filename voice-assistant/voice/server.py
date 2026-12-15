#!/usr/bin/env python3
"""CodePlans Voice Assistant — speech service (Pipecat local/laptop profile).

Pipeline (per WebSocket connection):

  browser mic (16 kHz PCM16 over WS)
    → FastAPIWebsocketTransport (BrowserAudioSerializer)
    → VADProcessor(Silero VAD, stop_secs=0.2)
    → MoonshineSTTService (local ONNX, streaming-capable model, CPU)
    → UserTurnProcessor (VAD start + Smart Turn v3.2 end-of-turn)
    → OrchestratorProcessor  (HTTP → Node orchestrator: CodePlans MCP skills + confirmation gate)
    → KokoroTTSService (Kokoro-82M, 24 kHz)
    → browser speaker (24 kHz PCM16 over WS)

JSON control messages are sent to the browser as WebSocket text frames:
  {"type": "ready"}
  {"type": "transcript", "text": "...", "final": true}
  {"type": "assistant", "result": {...}}
  {"type": "interrupt"}            (barge-in: stop queued TTS audio)
  {"type": "error", "message": "..."}

Env:
  VOICE_PORT      default 4180
  NODE_URL        default http://localhost:4177   (Node orchestrator + UI server)
  STT_MODEL       default small-streaming        (Moonshine model: tiny|base|small-streaming|medium-streaming)
  KOKORO_VOICE    default af_heart
"""

import asyncio
import json
import os
from typing import Any

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from inference import runtime_from_env

from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    ErrorFrame,
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
    OutputAudioRawFrame,
    OutputTransportMessageFrame,
    OutputTransportMessageUrgentFrame,
    TranscriptionFrame,
    TTSSpeakFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.serializers.base_serializer import FrameSerializer
from pipecat.services.kokoro.tts import KokoroTTSService
from pipecat.services.moonshine.stt import MoonshineSTTService
from pipecat.transcriptions.language import Language
from pipecat.transports.websocket.fastapi import (
    FastAPIWebsocketParams,
    FastAPIWebsocketTransport,
)
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_processor import UserTurnProcessor
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

VOICE_PORT = int(os.environ.get("VOICE_PORT", "4180"))
NODE_URL = os.environ.get("NODE_URL", "http://localhost:4177").rstrip("/")
STT_MODEL = os.environ.get("STT_MODEL", "small-streaming")
KOKORO_VOICE = os.environ.get("KOKORO_VOICE", "af_heart")
VAD_STOP_SECS = float(os.environ.get("VAD_STOP_SECS", "0.2"))


class BrowserAudioSerializer(FrameSerializer):
    """Wire format for the browser: raw PCM16 mono audio (16 kHz in, 24 kHz out)
    as binary frames, plus JSON control messages as text frames."""

    class InputParams(FrameSerializer.InputParams):
        audio_in_sample_rate: int | None = 16000
        audio_out_sample_rate: int | None = 24000

    def __init__(self, **kwargs):
        super().__init__(params=self.InputParams(), **kwargs)

    async def serialize(self, frame: Frame) -> str | bytes | None:
        if isinstance(frame, OutputAudioRawFrame):
            return frame.audio
        if isinstance(frame, (OutputTransportMessageFrame, OutputTransportMessageUrgentFrame)):
            # Drop Pipecat's internal RTVI protocol messages (metrics, transcripts
            # we already send ourselves); forward only our own control messages.
            if self.should_ignore_frame(frame):
                return None
            return json.dumps(frame.message)
        if isinstance(frame, InterruptionFrame):
            await self._reset_audio_out()
            return json.dumps({"type": "interrupt"})
        return None

    async def deserialize(self, data: str | bytes) -> Frame | None:
        if isinstance(data, (bytes, bytearray)) and len(data) >= 2:
            return InputAudioRawFrame(
                audio=bytes(data),
                sample_rate=self.audio_in_sample_rate or 16000,
                num_channels=1,
            )
        return None


class OrchestratorProcessor(FrameProcessor):
    """Turns a completed user turn into a reply from the Node orchestrator.

    - The final transcript (TranscriptionFrame from Moonshine) is sent to the
      browser immediately as {"type":"transcript"}.
    - The reply is requested only once the turn is complete
      (UserStoppedSpeakingFrame from Smart Turn + VAD), so a mid-sentence pause
      does not trigger a premature answer.
    - The orchestrator's result is sent to the browser as {"type":"assistant"}
      and its `speech` is pushed into Kokoro TTS as a TTSSpeakFrame.
    """

    def __init__(self, *, session_id: str, node_url: str, transport: FastAPIWebsocketTransport, **kwargs):
        super().__init__(**kwargs)
        self._session_id = session_id
        self._node_url = node_url
        self._transport = transport
        self._client = httpx.AsyncClient(timeout=30.0)
        self._latest_transcript: str | None = None
        self._responding = False

    async def cleanup(self):
        await self._client.aclose()
        await super().cleanup()

    async def _send_json(self, payload: dict[str, Any]):
        await self._transport.output().send_message(OutputTransportMessageUrgentFrame(message=payload))

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        if isinstance(frame, TranscriptionFrame):
            text = (frame.text or "").strip()
            if text:
                self._latest_transcript = text
                await self._send_json({"type": "transcript", "text": text, "final": True})
            return  # consumed: do not forward to TTS

        if isinstance(frame, UserStoppedSpeakingFrame):
            text = self._latest_transcript
            self._latest_transcript = None
            if text:
                asyncio.create_task(self._respond(text))
            await self.push_frame(frame, direction)
            return

        if isinstance(frame, UserStartedSpeakingFrame):
            # A new user turn: drop any transcript left over from an unfinished turn.
            self._latest_transcript = None
            await self.push_frame(frame, direction)
            return

        await self.push_frame(frame, direction)

    async def _respond(self, text: str):
        if self._responding:
            return
        self._responding = True
        try:
            try:
                resp = await self._client.post(
                    f"{self._node_url}/api/utterance",
                    json={"sessionId": self._session_id, "text": text},
                )
                result = resp.json()
                if resp.status_code != 200:
                    raise RuntimeError(result.get("error") or f"HTTP {resp.status_code}")
            except Exception as e:  # noqa: BLE001
                await self._send_json({"type": "error", "message": f"Orchestrator failed: {e}"})
                return

            await self._send_json({"type": "assistant", "result": result})
            speech = result.get("speech")
            if speech:
                await self.push_frame(TTSSpeakFrame(text=speech), FrameDirection.DOWNSTREAM)
        finally:
            self._responding = False


app = FastAPI(title="CodePlans Voice Assistant — speech service")
inference_runtime = runtime_from_env()


class InferRouteRequest(BaseModel):
    utterance: str
    context: dict = {}


class InferRespondRequest(BaseModel):
    utterance: str
    intent: str
    templateSpeech: str
    detail: str = ""
    state: dict = {}


@app.get("/health")
async def health():
    return {
        "ok": True,
        "stt": f"moonshine:{STT_MODEL}",
        "tts": f"kokoro:{KOKORO_VOICE}",
        "nodeUrl": NODE_URL,
        "inference": inference_runtime.status(),
    }


@app.post("/infer/route")
async def infer_route(req: InferRouteRequest):
    """Optional on-device intent routing (advisory; the orchestrator validates and falls back)."""
    if not inference_runtime.enabled:
        raise HTTPException(status_code=503, detail="local inference is disabled (set LOCAL_INFERENCE=1)")
    try:
        result = await inference_runtime.route(req.utterance, req.context)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    return {"ok": True, **result}


@app.post("/infer/respond")
async def infer_respond(req: InferRespondRequest):
    """Optional on-device rewrite of a template reply into natural spoken text."""
    if not inference_runtime.enabled:
        raise HTTPException(status_code=503, detail="local inference is disabled (set LOCAL_INFERENCE=1)")
    try:
        result = await inference_runtime.respond(
            utterance=req.utterance,
            intent=req.intent,
            template_speech=req.templateSpeech,
            detail=req.detail,
            state=req.state,
        )
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}
    return {"ok": True, **result}


@app.websocket("/ws")
async def voice_ws(websocket: WebSocket, sessionId: str = ""):
    await websocket.accept()
    if not sessionId:
        await websocket.send_text(json.dumps({"type": "error", "message": "sessionId query parameter is required"}))
        await websocket.close()
        return

    serializer = BrowserAudioSerializer()
    transport = FastAPIWebsocketTransport(
        websocket=websocket,
        params=FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            add_wav_header=False,
            serializer=serializer,
            allowed_origins=[],
        ),
    )

    vad = VADProcessor(vad_analyzer=SileroVADAnalyzer(params=VADParams(stop_secs=VAD_STOP_SECS)))

    stt = MoonshineSTTService(
        settings=MoonshineSTTService.Settings(model=STT_MODEL, language=Language.EN),
    )

    turns = UserTurnProcessor(
        user_turn_strategies=UserTurnStrategies(
            stop=[TurnAnalyzerUserTurnStopStrategy(turn_analyzer=LocalSmartTurnAnalyzerV3())],
        ),
        user_turn_stop_timeout=6.0,
    )

    orchestrator = OrchestratorProcessor(
        session_id=sessionId,
        node_url=NODE_URL,
        transport=transport,
    )

    tts = KokoroTTSService(
        settings=KokoroTTSService.Settings(voice=KOKORO_VOICE, language=Language.EN_US, speed=1.0),
    )

    pipeline = Pipeline(
        [
            transport.input(),
            vad,
            stt,
            turns,
            orchestrator,
            tts,
            transport.output(),
        ]
    )

    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(
            audio_in_sample_rate=16000,
            audio_out_sample_rate=24000,
            enable_metrics=True,
        ),
        idle_timeout_secs=None,
        cancel_on_idle_timeout=False,
    )

    @transport.event_handler("on_client_connected")
    async def on_client_connected(_transport, _websocket):
        await orchestrator._send_json({"type": "ready"})

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _websocket):
        await worker.cancel()

    @worker.event_handler("on_pipeline_error")
    async def on_pipeline_error(_worker, frame: ErrorFrame):
        try:
            await orchestrator._send_json({"type": "error", "message": frame.error})
        except Exception:  # noqa: BLE001
            pass

    runner = WorkerRunner()
    try:
        await runner.add_workers(worker)
        await runner.run()
    except WebSocketDisconnect:
        pass
    except Exception as e:  # noqa: BLE001
        print(f"[voice] pipeline error: {type(e).__name__}: {e}", flush=True)


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=VOICE_PORT, log_level="info")
