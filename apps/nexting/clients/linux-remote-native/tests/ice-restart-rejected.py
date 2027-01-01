#!/usr/bin/env python3
"""Verify Linux peer fails closed with ice_restart_unsupported on iceRestart: true."""

import base64
import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstSdp", "1.0")
gi.require_version("GstWebRTC", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC

IDENTITY = {
    "version": 1,
    "accountId": "linux-ice-restart-check",
    "sessionId": "12345678-0000-4000-8000-0123456789cd",
    "generation": "ice-restart-check",
}


class PeerClient:
    def __init__(self, binary):
        env = os.environ.copy()
        env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/nonexistent-nexting-test-bus"
        self.process = subprocess.Popen(
            [str(binary), "--serve"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env=env,
        )
        self.events = queue.SimpleQueue()
        self.seq = 0
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self):
        try:
            for line in self.process.stdout:
                self.events.put(json.loads(line))
        finally:
            self.events.put(None)

    def send(self, kind, **kwargs):
        self.seq += 1
        req = f"r{self.seq}"
        self.process.stdin.write(json.dumps(dict(IDENTITY, type=kind, requestId=req, **kwargs)) + "\n")
        self.process.stdin.flush()
        return req

    def wait_event(self, predicate, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                ev = self.events.get(timeout=0.05)
            except queue.Empty:
                continue
            assert ev is not None, "worker exited unexpectedly"
            if predicate(ev):
                return ev
        raise AssertionError("timed out waiting for worker event")

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
        self.process.wait(timeout=4)


def check_pre_offer_rejected(binary):
    peer = PeerClient(binary)
    try:
        req = peer.send("peer.create", role="host", purpose="files", iceServers=[])
        created = peer.wait_event(lambda e: e["requestId"] == req)
        assert created["type"] == "peer.created"
        req = peer.send("peer.offer", iceRestart=True)
        err = peer.wait_event(lambda e: e["type"] == "peer.error")
        assert err["requestId"] == req
        assert err["code"] == "ice_restart_unsupported"
        assert err["fatal"] is True
        assert peer.process.wait(timeout=4) == 1
    finally:
        peer.close()


def check_connected_restart_rejected(binary):
    peer = PeerClient(binary)
    pipeline = Gst.Pipeline.new(None)
    rtc = Gst.ElementFactory.make("webrtcbin", "answerer")
    rtc.props.bundle_policy = GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
    pipeline.add(rtc)
    answer_mids = []
    answerer_cands = queue.SimpleQueue()
    file_ch = []
    file_open = [False]
    host_open = [False]
    connected = [False]

    def on_cand(_rtc, idx, cand):
        if cand:
            answerer_cands.put((idx, cand))

    def on_dc(_rtc, ch):
        if ch.props.label == "file":
            file_ch.append(ch)
            ch.connect("on-open", lambda _c: file_open.__setitem__(0, True))
            if ch.props.ready_state == GstWebRTC.WebRTCDataChannelState.OPEN:
                file_open[0] = True

    rtc.connect("on-ice-candidate", on_cand)
    rtc.connect("on-data-channel", on_dc)
    pipeline.set_state(Gst.State.PLAYING)

    try:
        req = peer.send("peer.create", role="host", purpose="files", iceServers=[])
        assert peer.wait_event(lambda e: e["requestId"] == req)["type"] == "peer.created"
        req = peer.send("peer.offer")
        offer = peer.wait_event(lambda e: e["requestId"] == req)
        assert offer["type"] == "peer.description"

        status, sdp = GstSdp.SDPMessage.new()
        assert status == GstSdp.SDPResult.OK
        assert GstSdp.sdp_message_parse_buffer(offer["sdp"].encode(), sdp) == GstSdp.SDPResult.OK
        p = Gst.Promise.new()
        rtc.emit("set-remote-description", GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp), p)
        assert p.wait() == Gst.PromiseResult.REPLIED

        answer_promise = Gst.Promise.new()
        rtc.emit("create-answer", None, answer_promise)
        assert answer_promise.wait() == Gst.PromiseResult.REPLIED
        answer_reply = answer_promise.get_reply()
        ans = answer_reply.get_value("answer")
        ans_sdp = ans.sdp.as_text()
        answer_mids.extend(line.removeprefix("a=mid:") for line in ans_sdp.splitlines() if line.startswith("a=mid:"))
        p2 = Gst.Promise.new()
        rtc.emit("set-local-description", ans, p2)
        assert p2.wait() == Gst.PromiseResult.REPLIED
        del answer_reply, answer_promise

        req = peer.send("peer.setDescription", descriptionType="answer", sdp=ans_sdp)
        deadline = time.monotonic() + 10
        applied = False
        while time.monotonic() < deadline and not (applied and connected[0] and file_open[0] and host_open[0]):
            while not answerer_cands.empty():
                idx, cand = answerer_cands.get()
                peer.send("peer.addCandidate", sdpMLineIndex=idx, sdpMid=answer_mids[idx], candidate=cand)
            try:
                ev = peer.events.get(timeout=0.02)
            except queue.Empty:
                continue
            assert ev is not None
            if ev["requestId"] == req and ev["type"] == "peer.descriptionApplied":
                applied = True
            elif ev["type"] == "peer.candidate":
                rtc.emit("add-ice-candidate", ev["sdpMLineIndex"], ev["candidate"])
            elif ev["type"] == "peer.state":
                connected[0] = ev["state"] == "connected"
            elif ev["type"] == "peer.fileChannel":
                host_open[0] = ev["state"] == "open"
        assert applied and connected[0] and file_open[0] and host_open[0], "initial file-only connection failed"

        # Now request ICE restart: must fail closed with ice_restart_unsupported (GStreamer 1.28.2 limitation).
        req = peer.send("peer.offer", iceRestart=True)
        err = peer.wait_event(lambda e: e["type"] == "peer.error")
        assert err["requestId"] == req
        assert err["code"] == "ice_restart_unsupported"
        assert err["fatal"] is True
        assert peer.process.wait(timeout=4) == 1
    finally:
        pipeline.set_state(Gst.State.NULL)
        peer.close()


def main():
    binary = Path(sys.argv[1]).resolve()
    Gst.init(None)
    check_pre_offer_rejected(binary)
    check_connected_restart_rejected(binary)
    print("ICE restart fail-closed regression passed (ice_restart_unsupported before and after connect)")


if __name__ == "__main__":
    main()
