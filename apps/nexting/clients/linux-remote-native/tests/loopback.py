#!/usr/bin/env python3
"""Exercise the native JSONL peer against an independent GStreamer answerer."""

import argparse
import base64
import hashlib
import json
import os
import queue
import struct
import subprocess
import threading
import time
import zlib
from pathlib import Path

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstSdp", "1.0")
gi.require_version("GstWebRTC", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC

IDENTITY = {
    "version": 1,
    "accountId": "linux-loopback",
    "sessionId": "12345678-0000-4000-8000-0123456789ab",
    "generation": "loopback",
}


def make_synthetic_png(seed, width=140, height=140):
    """Build a valid deterministic PNG larger than 32 KiB so clipboard chunking is exercised."""
    def chunk(kind, payload):
        crc = zlib.crc32(kind + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", crc)

    state = seed & 0xFFFFFFFF or 1
    rows = bytearray()
    for _ in range(height):
        rows.append(0)
        for _ in range(width * 3):
            state ^= (state << 13) & 0xFFFFFFFF
            state ^= (state >> 17) & 0xFFFFFFFF
            state ^= (state << 5) & 0xFFFFFFFF
            rows.append(state & 0xFF)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(rows), level=1)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


class Loopback:
    def __init__(self, binary, desktop, test_input, file_frame_size, test_clipboard, test_audio=False):
        self.file_frame = bytes(i % 256 for i in range(file_frame_size))
        self.desktop = desktop
        self.test_input = test_input
        self.test_clipboard = test_clipboard
        self.test_audio = test_audio
        self.clip_channel = None
        self.clip_frames = []
        self.clip_states = []
        self.clip_result = None
        self.audio_frames = 0
        self.audio_events = []
        env = os.environ.copy()
        if not desktop:
            env.update(DBUS_SESSION_BUS_ADDRESS="unix:path=/nonexistent-nexting-test-bus")
        self.process = subprocess.Popen(
            [binary, "--serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, env=env,
        )
        self.worker_events = queue.SimpleQueue()
        self.answerer_events = queue.SimpleQueue()
        self.pending = {}
        self.next_request = 0
        self.frames = 0
        self.answer_mids = []
        self.file = None
        self.file_open = False
        self.host_open = False
        self.connected = False
        self.host_frame = None
        self.answerer_frame = None
        self.displays = None
        self.candidates = 0
        self.input_epoch = None
        self.control = None
        self.window = None
        self.clicks = 0
        if self.test_input or self.test_clipboard:
            self.open_input_fixture()
        if self.test_clipboard:
            self.clip_set(b"isolated-startup-baseline")
        self.pipeline = Gst.Pipeline.new(None)
        self.rtc = Gst.ElementFactory.make("webrtcbin", "peer")
        self.rtc.props.bundle_policy = GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
        self.pipeline.add(self.rtc)
        self.bus = self.pipeline.get_bus()
        self.rtc.connect("on-ice-candidate", self.on_candidate)
        self.rtc.connect("on-data-channel", self.on_channel)
        self.rtc.connect("pad-added", self.on_video_pad)
        self.pipeline.set_state(Gst.State.PLAYING)
        threading.Thread(target=self.read_worker, daemon=True).start()

    def open_input_fixture(self):
        gi.require_version("Gtk", "4.0")
        from gi.repository import Gtk

        self.window = Gtk.Window(title="Nexting Linux input loopback")
        self.editor = Gtk.TextView()
        self.window.set_child(self.editor)
        clicks = Gtk.GestureClick()
        clicks.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        clicks.connect("pressed", self.on_click)
        self.window.add_controller(clicks)
        self.window.maximize()
        self.window.present()
        self.editor.grab_focus()

    def clip_set_mime(self, mime, data):
        from gi.repository import Gdk

        provider = Gdk.ContentProvider.new_for_bytes(mime, GLib.Bytes.new(data))
        self.window.get_display().get_clipboard().set_content(provider)

    def clip_set_union(self, entries):
        from gi.repository import Gdk

        providers = [Gdk.ContentProvider.new_for_bytes(mime, GLib.Bytes.new(data)) for mime, data in entries]
        self.window.get_display().get_clipboard().set_content(Gdk.ContentProvider.new_union(providers))

    def clip_set(self, data):
        self.clip_set_mime("text/plain;charset=utf-8", data)

    def clip_read_bytes(self, mime):
        clipboard = self.window.get_display().get_clipboard()
        state = {"done": False, "data": None, "error": None}
        chunks = bytearray()

        def on_chunk(stream, result):
            try:
                block = stream.read_bytes_finish(result)
                raw = block.get_data()
                if raw:
                    chunks.extend(raw)
                    stream.read_bytes_async(16384, GLib.PRIORITY_DEFAULT, None, on_chunk)
                else:
                    stream.close(None)
                    state["data"] = bytes(chunks)
                    state["done"] = True
            except Exception as exc:
                state["error"] = exc
                state["done"] = True

        def on_read(cb, result):
            try:
                stream, got_mime = cb.read_finish(result)
                assert got_mime == mime, f"expected {mime}, got {got_mime}"
                stream.read_bytes_async(16384, GLib.PRIORITY_DEFAULT, None, on_chunk)
            except Exception as exc:
                state["error"] = exc
                state["done"] = True

        clipboard.read_async([mime], GLib.PRIORITY_DEFAULT, None, on_read)
        self.wait(lambda: state["done"])
        if state["error"] is not None:
            raise state["error"]
        return state["data"]

    def on_click(self, *_args):
        self.clicks += 1

    def entered_text(self):
        buf = self.editor.get_buffer()
        return buf.get_text(buf.get_start_iter(), buf.get_end_iter(), True)

    def read_worker(self):
        try:
            for line in self.process.stdout:
                self.worker_events.put(json.loads(line))
        finally:
            self.worker_events.put(None)

    def close(self):
        if self.window:
            self.window.destroy()
        self.pipeline.set_state(Gst.State.NULL)
        if self.process.poll() is None:
            self.process.terminate()
        self.process.wait(timeout=4)

    def on_channel(self, _rtc, channel):
        if channel.props.label == "file":
            self.file = channel
            channel.connect("on-open", lambda _channel: self.answerer_events.put(("file-open", None)))
            channel.connect("on-message-data", lambda _channel, data:
                            self.answerer_events.put(("file-frame", data.get_data())))
            if channel.props.ready_state == GstWebRTC.WebRTCDataChannelState.OPEN:
                self.answerer_events.put(("file-open", None))
        elif channel.props.label == "clipboard":
            self.clip_channel = channel
            channel.connect("on-message-string", lambda _channel, data:
                            self.answerer_events.put(("clipboard", json.loads(data))))
        elif channel.props.label == "control":
            self.control = channel
            channel.connect("on-message-string", lambda _channel, data:
                            self.answerer_events.put(("control", json.loads(data))))

    def on_candidate(self, _rtc, index, candidate):
        if candidate:
            self.answerer_events.put(("candidate", (index, candidate)))

    def on_video_pad(self, _rtc, pad):
        if not self.desktop or pad.direction != Gst.PadDirection.SRC:
            return
        caps = pad.get_current_caps()
        media = caps.get_structure(0).get_string("media") if caps else "video"
        if media == "audio":
            decoder = Gst.parse_bin_from_description(
                "queue ! rtpopusdepay ! opusdec ! fakesink name=areceipt sync=false signal-handoffs=true",
                True,
            )
            self.pipeline.add(decoder)
            sink = decoder.get_by_name("areceipt")
            sink.connect("handoff", lambda *_args: self.answerer_events.put(("audio-decoded", None)))
            assert pad.link(decoder.get_static_pad("sink")) == Gst.PadLinkReturn.OK
            decoder.sync_state_with_parent()
            return
        decoder = Gst.parse_bin_from_description(
            "queue ! rtph264depay ! h264parse ! openh264dec ! fakesink name=receipt sync=false signal-handoffs=true",
            True,
        )
        self.pipeline.add(decoder)
        sink = decoder.get_by_name("receipt")
        sink.connect("handoff", lambda *_args: self.answerer_events.put(("decoded", None)))
        assert pad.link(decoder.get_static_pad("sink")) == Gst.PadLinkReturn.OK
        decoder.sync_state_with_parent()

    def send(self, kind, **kwargs):
        self.next_request += 1
        request = "r" + str(self.next_request) if kind != "peer.fileSend" else None
        self.process.stdin.write(json.dumps(dict(IDENTITY, type=kind, requestId=request, **kwargs)) + "\n")
        self.process.stdin.flush()
        return request

    def drain(self):
        context = GLib.MainContext.default()
        while context.pending():
            context.iteration(False)
        if self.bus:
            message = self.bus.pop_filtered(Gst.MessageType.ERROR)
            if message:
                error, details = message.parse_error()
                raise AssertionError(f"answerer pipeline {error}: {details}")
        while not self.worker_events.empty():
            event = self.worker_events.get()
            assert event is not None, "worker exited"
            assert all(event[key] == value for key, value in IDENTITY.items())
            kind = event["type"]
            if kind == "peer.error":
                raise AssertionError(event["code"])
            if event["requestId"]:
                self.pending[event["requestId"]] = event
            elif kind == "peer.candidate":
                self.candidates += 1
                self.rtc.emit("add-ice-candidate", event["sdpMLineIndex"], event["candidate"])
            elif kind == "peer.state":
                self.connected = event["state"] == "connected"
            elif kind == "peer.fileChannel":
                self.host_open = event["state"] == "open"
            elif kind == "peer.fileFrame":
                self.host_frame = base64.b64decode(event["base64"], validate=True)
            elif kind == "peer.clipboard":
                self.clip_states.append(event)
            elif kind == "peer.audio":
                assert event["state"] in ("disabled", "starting", "running", "failed")
                assert event["captureMode"] in ("none", "process", "endpoint")
                assert event["audibleFrames"] <= event["capturedFrames"]
                assert event["decodedAudibleFrames"] <= event["decodedFrames"]
                self.audio_events.append(event)
        while not self.answerer_events.empty():
            event, payload = self.answerer_events.get()
            if event == "candidate":
                index, candidate = payload
                self.send("peer.addCandidate", sdpMLineIndex=index,
                          sdpMid=self.answer_mids[index], candidate=candidate)
            elif event == "file-open":
                self.file_open = True
            elif event == "file-frame":
                self.answerer_frame = payload
            elif event == "decoded":
                self.frames += 1
            elif event == "audio-decoded":
                self.audio_frames += 1
            elif event == "clipboard":
                self.clip_frames.append(payload)
            elif event == "control":
                if payload["type"] == "displayList":
                    self.displays = payload
                elif payload["type"] == "controlReady":
                    self.input_epoch = payload["inputEpoch"]

    def wait(self, condition, timeout=15):
        start = time.monotonic()
        while not condition():
            self.drain()
            assert time.monotonic() - start < timeout, (
                f"loopback timed out (connected={self.connected}, file={self.file_open}/{self.host_open}, "
                f"decoded_frames={self.frames}, display={self.displays is not None}, epoch={self.input_epoch})"
            )
            time.sleep(0.005)

    def request(self, command, expected, timeout=15, **kwargs):
        request = self.send(command, **kwargs)
        self.wait(lambda: request in self.pending, timeout)
        event = self.pending.pop(request)
        assert event["type"] == expected, event["type"]
        return event

    def promise(self, signal, *args):
        promise = Gst.Promise.new()
        self.rtc.emit(signal, *args, promise)
        assert promise.wait() == Gst.PromiseResult.REPLIED
        reply = promise.get_reply()
        assert reply is None or not reply.has_field("error")
        return promise, reply

    def send_input(self, epoch, sequence, kind, **fields):
        packet = {"inputEpoch": epoch, "sequence": sequence, "kind": kind, "displayId": self.displays["activeId"],
                  "modifiers": 0, "pressedKeys": [], "pressedButtons": [], **fields}
        assert self.control.send_string_full(json.dumps(packet))

    def check_input(self):
        epoch = 7
        self.wait(lambda: self.input_epoch == epoch and self.window.is_active())
        self.send_input(epoch, 1, "pointer.button", button="left", isDown=True, normalizedX=0.5, normalizedY=0.5)
        self.send_input(epoch, 2, "pointer.button", button="left", isDown=False)
        self.send_input(epoch - 1, 3, "keyboard.key", keyCode=11, isDown=True)
        self.send_input(epoch - 1, 4, "keyboard.key", keyCode=11, isDown=False)
        self.send_input(epoch, 3, "keyboard.key", keyCode=0, isDown=True)
        self.send_input(epoch, 4, "keyboard.key", keyCode=0, isDown=False)
        self.wait(lambda: self.clicks == 1 and len(self.entered_text()) >= 1)
        assert self.entered_text() == "a"
        gate = self.request("peer.inputGate", "peer.inputConfigured", inputEpoch=epoch + 1)
        assert gate["inputEpoch"] == epoch + 1
        self.wait(lambda: self.input_epoch == epoch + 1)
        self.send_input(epoch, 5, "keyboard.key", keyCode=11, isDown=True)
        self.send_input(epoch, 6, "keyboard.key", keyCode=11, isDown=False)
        self.send_input(epoch + 1, 1, "keyboard.key", keyCode=8, isDown=True, modifiers=1)
        self.send_input(epoch + 1, 2, "keyboard.key", keyCode=8, isDown=False)
        self.wait(lambda: len(self.entered_text()) >= 2)
        actual = self.entered_text()
        classes = {"ac": "shift absent", "Ca": "fixture caret moved", "ab": "old epoch accepted"}
        assert actual == "aC", f"final input mismatch: {classes.get(actual, 'unexpected fixture contents')}"

    def send_clip(self, kind, **kwargs):
        assert self.clip_channel.send_string_full(json.dumps({"type": "clipboard." + kind, **kwargs}))

    def check_clipboard(self):
        def packets(kind):
            return [x for x in self.clip_frames if x["type"] == "clipboard." + kind]

        self.wait(lambda: bool(packets("hello")))
        assert packets("hello")[0]["enabled"] is True
        self.send_clip("hello", v=1, enabled=True, maxTextBytes=1048576, maxImageBytes=4194304)
        self.wait(lambda: self.window.is_active())
        until = time.monotonic() + .3
        self.wait(lambda: time.monotonic() >= until)
        assert not packets("offer"), "initial fixture must not be sent"

        local = b"nexting-synthetic-host-clipboard"
        self.clip_set(local)
        self.wait(lambda: bool(packets("chunk")))
        assert len(packets("offer")) == 1
        assert packets("offer")[0]["sha256"] == hashlib.sha256(local).hexdigest()
        assert base64.b64decode(packets("chunk")[0]["data"]) == local
        self.send_clip("result", changeId=packets("offer")[0]["changeId"], status="applied")
        remote = b"nexting-synthetic-controller-clipboard"
        self.send_clip("offer", changeId="synthetic-one", uniformType="public.utf8-plain-text",
                       byteCount=len(remote), sha256=hashlib.sha256(remote).hexdigest(), chunkCount=1)
        self.send_clip("chunk", changeId="synthetic-one", index=0, data=base64.b64encode(remote).decode())
        self.wait(lambda: bool(packets("result")))
        assert packets("result")[0]["status"] == "applied"
        clipboard = self.window.get_display().get_clipboard()

        def read_done(clipboard, result):
            self.clip_result = clipboard.read_text_finish(result)

        clipboard.read_text_async(None, read_done)
        self.wait(lambda: self.clip_result is not None)
        assert self.clip_result == remote.decode()
        assert len(packets("offer")) == 1, "portal-owned clipboard was echoed"

        # Multi-chunk synthetic PNG (> 32 KiB) bidirectional sync.
        host_png = make_synthetic_png(1)
        assert len(host_png) > 32768
        host_png_chunks = (len(host_png) + 16383) // 16384
        assert host_png_chunks >= 3
        self.clip_set_mime("image/png", host_png)
        self.wait(lambda: len(packets("offer")) >= 2)
        png_offer = packets("offer")[1]
        assert png_offer["uniformType"] == "public.png"
        assert png_offer["byteCount"] == len(host_png)
        assert png_offer["chunkCount"] == host_png_chunks
        assert png_offer["sha256"] == hashlib.sha256(host_png).hexdigest()
        self.wait(lambda: len([c for c in packets("chunk") if c["changeId"] == png_offer["changeId"]]) == host_png_chunks)
        got_chunks = sorted(
            [c for c in packets("chunk") if c["changeId"] == png_offer["changeId"]],
            key=lambda c: c["index"],
        )
        assert [c["index"] for c in got_chunks] == list(range(host_png_chunks))
        reassembled = b"".join(base64.b64decode(c["data"]) for c in got_chunks)
        assert reassembled == host_png
        self.send_clip("result", changeId=png_offer["changeId"], status="applied")

        ctrl_png = make_synthetic_png(2)
        assert len(ctrl_png) > 32768 and ctrl_png != host_png
        ctrl_png_chunks = (len(ctrl_png) + 16383) // 16384
        assert ctrl_png_chunks >= 3
        self.send_clip("offer", changeId="synthetic-png", uniformType="public.png",
                       byteCount=len(ctrl_png), sha256=hashlib.sha256(ctrl_png).hexdigest(), chunkCount=ctrl_png_chunks)
        for index in range(ctrl_png_chunks):
            piece = ctrl_png[index * 16384:(index + 1) * 16384]
            self.send_clip("chunk", changeId="synthetic-png", index=index, data=base64.b64encode(piece).decode())
        self.wait(lambda: any(r["changeId"] == "synthetic-png" for r in packets("result")))
        png_result = [r for r in packets("result") if r["changeId"] == "synthetic-png"][0]
        assert png_result["status"] == "applied"
        readback_png = self.clip_read_bytes("image/png")
        assert readback_png == ctrl_png
        assert hashlib.sha256(readback_png).hexdigest() == hashlib.sha256(ctrl_png).hexdigest()
        until = time.monotonic() + .3
        self.wait(lambda: time.monotonic() >= until)
        assert len(packets("offer")) == 2, "portal-owned PNG clipboard was echoed"

        # Password manager hint must never be synced.
        self.clip_set_union([
            ("text/plain;charset=utf-8", b"nexting-synthetic-password-hint-skip"),
            ("x-kde-passwordManagerHint", b"secret"),
        ])
        until = time.monotonic() + .4
        self.wait(lambda: time.monotonic() >= until)
        assert len(packets("offer")) == 2, "password-manager-hint clipboard must be skipped"

        # Disable via clipboard.hello {enabled:false}, verify local change ignored, then re-enable and resume.
        state_mark = len(self.clip_states)
        self.send_clip("hello", v=1, enabled=False, maxTextBytes=1048576, maxImageBytes=4194304)
        self.wait(lambda: any(e["state"] == "unavailable" for e in self.clip_states[state_mark:]))
        self.clip_set(b"nexting-synthetic-disabled-ignored")
        until = time.monotonic() + .4
        self.wait(lambda: time.monotonic() >= until)
        assert len(packets("offer")) == 2, "local clipboard changed while disabled must not sync"

        state_mark = len(self.clip_states)
        self.send_clip("hello", v=1, enabled=True, maxTextBytes=1048576, maxImageBytes=4194304)
        self.wait(lambda: any(e["state"] == "available" for e in self.clip_states[state_mark:]))
        resumed = b"nexting-synthetic-resumed-after-reenable"
        self.clip_set(resumed)
        self.wait(lambda: len(packets("offer")) >= 3)
        resumed_offer = packets("offer")[2]
        assert resumed_offer["sha256"] == hashlib.sha256(resumed).hexdigest()
        self.wait(lambda: any(c["changeId"] == resumed_offer["changeId"] for c in packets("chunk")))
        resumed_chunk = [c for c in packets("chunk") if c["changeId"] == resumed_offer["changeId"]][0]
        assert base64.b64decode(resumed_chunk["data"]) == resumed
        self.send_clip("result", changeId=resumed_offer["changeId"], status="applied")

        # Closing clipboard channel must report peer.clipboard unavailable while video and file remain alive.
        state_mark = len(self.clip_states)
        self.clip_channel.close()
        self.wait(lambda: any(e["state"] == "unavailable" for e in self.clip_states[state_mark:]))
        frames_before = self.frames
        self.wait(lambda: self.frames > frames_before)
        post_clip_file = b"nexting-file-alive-after-clipboard-close"
        self.answerer_frame = None
        self.host_frame = None
        self.send("peer.fileSend", base64=base64.b64encode(post_clip_file).decode())
        self.wait(lambda: self.answerer_frame == post_clip_file)
        assert self.file.send_data_full(GLib.Bytes.new(post_clip_file[::-1]))
        self.wait(lambda: self.host_frame == post_clip_file[::-1])

    def run(self):
        fields = {"capture": {"fps": 15}, "file": True} if self.desktop else {"purpose": "files"}
        if self.test_input:
            fields["input"] = {"inputEpoch": 7, "inputApproved": True}
        if self.test_clipboard:
            fields["clipboard"] = True
        if self.test_audio:
            fields["audio"] = True
        receipt = self.request("peer.create", "peer.created", timeout=85, role="host", iceServers=[], **fields)
        assert receipt["transportReady"] is False
        if not self.desktop:
            assert receipt["purpose"] == "files" and "capture" not in receipt
        offer = self.request("peer.offer", "peer.description")
        media = [line for line in offer["sdp"].splitlines() if line.startswith("m=")]
        assert any(line.startswith("m=application ") for line in media)
        assert any(line.startswith("m=video ") for line in media) == self.desktop
        if self.test_audio:
            assert any(line.startswith("m=audio ") for line in media)
            assert any(" msid:screen-audio " in line for line in offer["sdp"].splitlines())
        else:
            assert not any(line.startswith("m=audio ") for line in media)
        status, sdp = GstSdp.SDPMessage.new()
        assert status == GstSdp.SDPResult.OK
        assert GstSdp.sdp_message_parse_buffer(offer["sdp"].encode(), sdp) == GstSdp.SDPResult.OK
        self.promise("set-remote-description", GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp))
        # Keep both owners in scope until set-local-description copies the answer.
        _promise, reply = self.promise("create-answer", None)
        answer = reply.get_value("answer")
        answer_sdp = answer.sdp.as_text()
        self.answer_mids = [line.removeprefix("a=mid:") for line in answer_sdp.splitlines() if line.startswith("a=mid:")]
        self.promise("set-local-description", answer)
        self.request("peer.setDescription", "peer.descriptionApplied", descriptionType="answer", sdp=answer_sdp)
        self.wait(lambda: self.connected and self.file_open and self.host_open)
        self.send("peer.fileSend", base64=base64.b64encode(self.file_frame).decode())
        self.wait(lambda: self.answerer_frame is not None)
        assert self.answerer_frame == self.file_frame, f"answerer received {len(self.answerer_frame)} bytes"
        assert self.file.send_data_full(GLib.Bytes.new(self.file_frame[::-1]))
        self.wait(lambda: self.host_frame is not None)
        assert self.host_frame == self.file_frame[::-1] and self.candidates > 0
        if self.desktop:
            self.wait(lambda: self.frames > 0 and self.displays is not None)
            display = self.displays["displays"][0]
            assert display["id"] == self.displays["activeId"]
            assert display["frameWidth"] > 0 and display["frameHeight"] > 0
        if self.test_input:
            self.check_input()
        if self.test_clipboard:
            self.check_clipboard()
        if self.test_audio:
            self.wait(lambda: self.audio_frames > 0 and any(e["state"] == "running" for e in self.audio_events))
        # Drain the matching close receipt before processing EOF.
        request = self.send("peer.close")
        while True:
            event = self.worker_events.get(timeout=8)
            assert event is not None, "worker exited without close receipt"
            if event["requestId"] == request:
                assert event["type"] == "peer.closed"
                break
        assert self.process.wait(timeout=4) == 0
        return {"connected": self.connected, "decoded_frames": self.frames,
                "decoded_audio_frames": self.audio_frames,
                "file_round_trip_bytes": len(self.file_frame) * 2,
                "local_candidate_count": self.candidates, "input_receipt": self.test_input,
                "clipboard_receipt": self.test_clipboard, "audio_receipt": self.test_audio}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--desktop", action="store_true")
    parser.add_argument("--input", action="store_true", help="requires a dedicated authorized desktop and GTK 4")
    parser.add_argument("--clipboard", action="store_true", help="uses only synthetic data on a dedicated desktop")
    parser.add_argument("--audio", action="store_true", help="tests PipeWire default sink monitor Opus audio on a desktop")
    parser.add_argument("--file-frame-size", type=int, default=48 * 1024)
    args = parser.parse_args()
    if args.file_frame_size < 1 or args.file_frame_size > 64 * 1024:
        parser.error("file frame size must be in 1..65536 bytes")
    Gst.init(None)
    test = Loopback(args.binary.resolve(), args.desktop or args.input or args.clipboard or args.audio,
                    args.input, args.file_frame_size, args.clipboard, args.audio)
    try:
        print(json.dumps(test.run(), sort_keys=True))
    finally:
        test.close()


if __name__ == "__main__":
    main()
