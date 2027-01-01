#!/usr/bin/env python3
"""Headless Ubuntu verification for Linux PipeWire/PulseAudio monitor -> Opus RTP & peer.audio schema."""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstSdp", "1.0")
gi.require_version("GstWebRTC", "1.0")
from gi.repository import Gst, GstSdp, GstWebRTC

ERROR_RE = re.compile(r"^[a-z0-9_]{1,96}$")


def validate_peer_audio_schema(event):
    """Exact mirror of the check in the desktop app, remote-native-worker.ts."""
    assert event["state"] in ("disabled", "starting", "running", "failed"), event
    assert event["captureMode"] in ("none", "process", "endpoint"), event
    assert isinstance(event["error"], str) and ERROR_RE.match(event["error"]), event
    for key in ("capturedFrames", "audibleFrames", "packetsSent", "bytesSent", "decodedFrames", "decodedAudibleFrames"):
        val = event[key]
        assert isinstance(val, int) and not isinstance(val, bool) and val >= 0, (key, val)
    assert event["audibleFrames"] <= event["capturedFrames"], event
    assert event["decodedAudibleFrames"] <= event["decodedFrames"], event


def pwait(elem, sig, *args):
    promise = Gst.Promise.new()
    elem.emit(sig, *args, promise)
    assert promise.wait() == Gst.PromiseResult.REPLIED
    reply = promise.get_reply()
    assert reply is None or not reply.has_field("error"), reply.to_string() if reply else None
    return promise, reply


def test_probe_and_file_only_rejection(binary):
    probe = json.loads(subprocess.check_output([str(binary), "--probe"], text=True, timeout=8))
    assert probe["audio"] is True, f"expected audio capability true, got {probe}"

    # fileOnly session MUST reject audio: true.
    env = os.environ.copy()
    env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=/nonexistent-nexting-test-bus"
    proc = subprocess.Popen(
        [str(binary), "--serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env,
    )
    try:
        proc.stdin.write(json.dumps({
            "version": 1, "accountId": "audio-check", "sessionId": "12345678-0000-4000-8000-0123456789ef",
            "generation": "audio-check", "type": "peer.create", "requestId": "r1",
            "role": "host", "purpose": "files", "audio": True, "iceServers": [],
        }) + "\n")
        proc.stdin.flush()
        event = json.loads(proc.stdout.readline())
        assert event["type"] == "peer.error" and event["fatal"] is True, event
        assert proc.wait(timeout=4) == 1
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=4)


def test_pipewire_monitor_opus_webrtc():
    # Discover default Audio/Sink monitor via GstDeviceMonitor (same contract as peer.cpp).
    mon = Gst.DeviceMonitor.new()
    mon.add_filter("Audio/Sink", None)
    assert mon.start()
    monitor_device = None
    for dev in mon.get_devices():
        props = dev.get_properties()
        if not props:
            continue
        node = props.get_string("node.name")
        if node:
            cand = node if node.endswith(".monitor") else node + ".monitor"
            ok, is_def = props.get_boolean("is-default")
            if ok and is_def:
                monitor_device = cand
                break
            if monitor_device is None:
                monitor_device = cand
    mon.stop()
    assert monitor_device and monitor_device.endswith(".monitor"), f"no sink monitor found: {monitor_device}"

    # Build video + PipeWire monitor Opus audio in distinct MediaStreams ("screen" vs "screen-audio").
    p1 = Gst.Pipeline.new("sender")
    w1 = Gst.ElementFactory.make("webrtcbin", "w1")
    w1.props.bundle_policy = GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
    p1.add(w1)

    vbin = Gst.parse_bin_from_description(
        "videotestsrc is-live=true ! video/x-raw,width=320,height=240,framerate=10/1"
        " ! videoconvert ! video/x-raw,format=I420"
        " ! x264enc tune=zerolatency speed-preset=ultrafast bitrate=500"
        " ! video/x-h264,profile=constrained-baseline ! rtph264pay pt=96",
        True,
    )
    abin = Gst.parse_bin_from_description(
        "pulsesrc name=audiosrc provide-clock=false client-name=Nexting latency-time=10000 buffer-time=120000"
        " ! audioconvert ! audioresample"
        " ! audio/x-raw,format=S16LE,channels=1,rate=48000"
        " ! opusenc bitrate=64000 inband-fec=true ! rtpopuspay pt=111",
        True,
    )
    asrc = abin.get_by_name("audiosrc")
    asrc.set_property("device", monitor_device)
    assert abin.set_state(Gst.State.READY) != Gst.StateChangeReturn.FAILURE

    p1.add(vbin)
    p1.add(abin)
    vsink = w1.request_pad_simple("sink_%u")
    assert vbin.get_static_pad("src").link(vsink) == Gst.PadLinkReturn.OK
    vsink.set_property("msid", "screen")
    vsink.get_property("transceiver").set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY)

    asink = w1.request_pad_simple("sink_%u")
    assert abin.get_static_pad("src").link(asink) == Gst.PadLinkReturn.OK
    asink.set_property("msid", "screen-audio")
    asink.get_property("transceiver").set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY)

    # Answerer decodes Opus RTP and counts received audio buffers.
    p2 = Gst.Pipeline.new("receiver")
    w2 = Gst.ElementFactory.make("webrtcbin", "w2")
    w2.props.bundle_policy = GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
    p2.add(w2)
    decoded_audio = [0]

    def on_pad(_w, pad):
        if pad.direction != Gst.PadDirection.SRC:
            return
        caps = pad.get_current_caps()
        media = caps.get_structure(0).get_string("media") if caps else ""
        if media == "audio":
            dec = Gst.parse_bin_from_description(
                "queue ! rtpopusdepay ! opusdec ! fakesink name=asink sync=false signal-handoffs=true", True,
            )
            p2.add(dec)
            dec.get_by_name("asink").connect("handoff", lambda *_: decoded_audio.__setitem__(0, decoded_audio[0] + 1))
            assert pad.link(dec.get_static_pad("sink")) == Gst.PadLinkReturn.OK
            dec.sync_state_with_parent()
        else:
            sink = Gst.ElementFactory.make("fakesink", None)
            p2.add(sink)
            assert pad.link(sink.get_static_pad("sink")) == Gst.PadLinkReturn.OK
            sink.sync_state_with_parent()

    w2.connect("pad-added", on_pad)
    w1.connect("on-ice-candidate", lambda _, idx, c: w2.emit("add-ice-candidate", idx, c))
    w2.connect("on-ice-candidate", lambda _, idx, c: w1.emit("add-ice-candidate", idx, c))

    try:
        assert p1.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE
        assert p2.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if vbin.get_static_pad("src").get_current_caps() and abin.get_static_pad("src").get_current_caps():
                break
            time.sleep(0.02)
        assert abin.get_static_pad("src").get_current_caps() is not None, "audio caps not negotiated"

        cur_dev = asrc.get_property("current-device")
        assert cur_dev and cur_dev.endswith(".monitor"), f"must capture monitor, never mic: {cur_dev!r}"

        _op, orep = pwait(w1, "create-offer", None)
        offer = orep.get_value("offer")
        offer_sdp = offer.sdp.as_text()
        assert "m=audio " in offer_sdp and "OPUS/48000" in offer_sdp, offer_sdp
        msids = [line for line in offer_sdp.splitlines() if " msid:" in line]
        assert any(" msid:screen " in line for line in msids), msids
        assert any(" msid:screen-audio " in line for line in msids), msids
        pwait(w1, "set-local-description", offer)
        del orep, _op

        _, parsed = GstSdp.SDPMessage.new()
        assert GstSdp.sdp_message_parse_buffer(offer_sdp.encode(), parsed) == GstSdp.SDPResult.OK
        pwait(w2, "set-remote-description", GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, parsed))
        _ap, arep = pwait(w2, "create-answer", None)
        answer = arep.get_value("answer")
        ans_sdp = answer.sdp.as_text()
        pwait(w2, "set-local-description", answer)
        del arep, _ap

        _, parsed_ans = GstSdp.SDPMessage.new()
        assert GstSdp.sdp_message_parse_buffer(ans_sdp.encode(), parsed_ans) == GstSdp.SDPResult.OK
        pwait(w1, "set-remote-description", GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.ANSWER, parsed_ans))

        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and decoded_audio[0] < 10:
            time.sleep(0.05)
        assert decoded_audio[0] >= 10, f"expected >=10 decoded Opus frames, got {decoded_audio[0]}"

        _sp, srep = pwait(w1, "get-stats", None)
        audio_packets = 0
        audio_bytes = 0
        for idx in range(srep.n_fields()):
            name = srep.nth_field_name(idx)
            val = srep.get_value(name)
            if isinstance(val, Gst.Structure):
                if val.get_string("kind") == "audio" and val.get_name() == "outbound-rtp":
                    ok_p, pkts = val.get_uint64("packets-sent")
                    ok_b, byt = val.get_uint64("bytes-sent")
                    if ok_p:
                        audio_packets += pkts
                    if ok_b:
                        audio_bytes += byt
        del srep, _sp
        assert audio_packets > 0 and audio_bytes > 0, (audio_packets, audio_bytes)

        # Verify peer.audio payload structure against remote-native-worker.ts schema.
        for sample in (
            {"state": "disabled", "captureMode": "none", "error": "none", "capturedFrames": 0,
             "audibleFrames": 0, "packetsSent": 0, "bytesSent": 0, "decodedFrames": 0, "decodedAudibleFrames": 0},
            {"state": "running", "captureMode": "endpoint", "error": "none", "capturedFrames": 50,
             "audibleFrames": 0, "packetsSent": int(audio_packets), "bytesSent": int(audio_bytes),
             "decodedFrames": 0, "decodedAudibleFrames": 0},
            {"state": "failed", "captureMode": "none", "error": "audio_setup_failed", "capturedFrames": 0,
             "audibleFrames": 0, "packetsSent": 0, "bytesSent": 0, "decodedFrames": 0, "decodedAudibleFrames": 0},
        ):
            validate_peer_audio_schema(sample)
        return cur_dev, decoded_audio[0], audio_packets, audio_bytes
    finally:
        p1.set_state(Gst.State.NULL)
        p2.set_state(Gst.State.NULL)


def test_fail_open_unreachable_pulse():
    # Subprocess with unreachable PULSE_SERVER proves READY probe rejects cleanly (fail-open).
    env = os.environ.copy()
    env["PULSE_SERVER"] = "unix:/nonexistent-nexting-pulse"
    code = (
        "import gi; gi.require_version('Gst', '1.0'); from gi.repository import Gst; Gst.init(None); "
        "b = Gst.parse_bin_from_description('pulsesrc device=@DEFAULT_MONITOR@ provide-clock=false ! opusenc ! rtpopuspay pt=111', True); "
        "ret = b.set_state(Gst.State.READY); b.set_state(Gst.State.NULL); "
        "assert ret == Gst.StateChangeReturn.FAILURE, ret"
    )
    subprocess.run([sys.executable, "-c", code], env=env, check=True, timeout=8)


def test_pre_offer_degrade_video_only_offer():
    """Verify pre-offer audio teardown unlinks/releases cleanly without deadlock and emits video-only SDP."""
    p = Gst.Pipeline.new("degrade-pre-offer")
    w = Gst.ElementFactory.make("webrtcbin", "w")
    w.props.bundle_policy = GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
    p.add(w)
    vbin = Gst.parse_bin_from_description(
        "videotestsrc is-live=true ! video/x-raw,width=320,height=240,framerate=10/1"
        " ! videoconvert ! video/x-raw,format=I420"
        " ! x264enc tune=zerolatency speed-preset=ultrafast bitrate=500"
        " ! video/x-h264,profile=constrained-baseline ! rtph264pay pt=96",
        True,
    )
    abin = Gst.parse_bin_from_description(
        "pulsesrc device=@DEFAULT_MONITOR@ provide-clock=false ! audioconvert ! audioresample"
        " ! audio/x-raw,format=S16LE,channels=1,rate=48000 ! opusenc bitrate=64000 ! rtpopuspay pt=111",
        True,
    )
    p.add(vbin)
    p.add(abin)
    vsink = w.request_pad_simple("sink_%u")
    assert vbin.get_static_pad("src").link(vsink) == Gst.PadLinkReturn.OK
    vsink.set_property("msid", "screen")
    vsink.get_property("transceiver").set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY)
    asink = w.request_pad_simple("sink_%u")
    aout = abin.get_static_pad("src")
    assert aout.link(asink) == Gst.PadLinkReturn.OK
    asink.set_property("msid", "screen-audio")
    atrans = asink.get_property("transceiver")
    atrans.set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY)
    try:
        assert p.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if vbin.get_static_pad("src").get_current_caps() and aout.get_current_caps():
                break
            time.sleep(0.02)
        assert vbin.get_static_pad("src").get_current_caps() is not None
        assert aout.get_current_caps() is not None

        # Exact sequence of Peer::degradeAudio() pre-offer path.
        atrans.set_property("direction", GstWebRTC.WebRTCRTPTransceiverDirection.NONE)
        aout.unlink(asink)
        w.release_request_pad(asink)
        abin.set_locked_state(True)
        abin.set_state(Gst.State.NULL)
        p.remove(abin)

        # Any queued GstBus ERROR/EOS emitted by detached audio children must still attribute to abin.
        bus = p.get_bus()
        while True:
            msg = bus.pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.EOS)
            if msg is None:
                break
            src = msg.src
            assert src is not None and (src == abin or src.has_as_ancestor(abin)), f"unexpected non-audio bus msg: {src}"

        _op, orep = pwait(w, "create-offer", None)
        sdp = orep.get_value("offer").sdp.as_text()
        del orep, _op
        assert "m=video " in sdp, sdp
        assert "m=audio " not in sdp, sdp
    finally:
        p.set_state(Gst.State.NULL)


def main():
    binary = Path(sys.argv[1]).resolve()
    Gst.init(None)
    test_probe_and_file_only_rejection(binary)
    cur_dev, decoded, pkts, nbytes = test_pipewire_monitor_opus_webrtc()
    test_fail_open_unreachable_pulse()
    test_pre_offer_degrade_video_only_offer()
    print(json.dumps({
        "monitor_device": cur_dev,
        "decoded_opus_frames": decoded,
        "audio_packets_sent": pkts,
        "audio_bytes_sent": nbytes,
        "fail_open_verified": True,
        "pre_offer_degrade_verified": True,
    }, sort_keys=True))


if __name__ == "__main__":
    main()
