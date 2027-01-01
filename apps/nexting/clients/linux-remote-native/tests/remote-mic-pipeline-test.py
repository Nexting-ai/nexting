#!/usr/bin/env python3
"""Headless PipeWire + GStreamer WebRTC loopback integration test for Wave 2 Linux Host virtual mic (Unified P1).

Validates against real `nexting-linux-remote --serve` + live PipeWire / pipewire-pulse:
  1. `--probe` reports `mic.available == true` with backend `"pipewire"`.
  2. `purpose: "mic"` (`session.micOnly.v1`) offers a `recvonly` Opus audio transceiver (`opus/48000/2`)
     + `"remote-mic"` DC with zero portal dialog and zero video m-line.
  3. Connected & Muted (P1 idle): `mic.hello` reports `defaultInputIsNextingMic == false`,
     `defaultInputAutoSwitched == false`, original system default mic stays untouched, zero backup file,
     and capturing directly from `nexting-mic` while muted yields RMS == 0.000000 even while 440 Hz RTP flows.
  4. Unconditional Speak Start (even while original mic has an active local capture stream):
     after `mic.gate(open=true)`, default source switches unconditionally to `nexting-mic`, backup is persisted,
     and `pw-record --target=nexting-mic`, `pulsesrc` (DEFAULT), and `libpulse-simple` (DEFAULT) all capture >0.15 RMS.
  5. Rapid back-to-back PTT inside 180 ms grace: closing `take-live-1` and opening `take-live-2` at +60 ms
     cancels the grace timer cleanly with zero default-source flap and continuous audio (>0.15 RMS).
  6. Normal Speak End -> 180 ms tail-restore grace: closing `take-live-2` restores original default source
     after ~180 ms and deletes `default-input-backup.json`.
  7. 80 ms silence watchdog + RTP recovery + immediate 0 ms fail-closed restore on `host_muted`:
     opening `take-live-3` switches cleanly again (never latched), 80 ms watchdog silences to 0.000000,
     RTP resumes to >0.15, and `peer.micControl(mute)` closes with `reason == "host_muted"` and restores
     original default immediately without waiting for the 180 ms grace.
  8. Manual pin override (`switchDefaultInput` stays pinned across speak-end >350 ms; `restoreDefaultInput`
     restores immediately) + `SIGKILL` crash teardown (`nexting-mic` vanishes immediately and fresh host2
     recovers stale `default-input-backup.json` & clears `default.configured.audio.source`).
"""
import ctypes
import json
import math
import os
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstSdp", "1.0")
gi.require_version("GstWebRTC", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC


def pw_dump():
    return json.loads(subprocess.check_output(["pw-dump"], text=True))


def has_nexting_node():
    return any(
        o.get("type") == "PipeWire:Interface:Node"
        and o.get("info", {}).get("props", {}).get("node.name") == "nexting-mic"
        for o in pw_dump()
    )


def default_audio_source():
    for o in pw_dump():
        if (
            o.get("type") == "PipeWire:Interface:Metadata"
            and o.get("props", {}).get("metadata.name") == "default"
        ):
            out = {}
            for m in o.get("metadata", []):
                k = m.get("key")
                if k in ("default.audio.source", "default.configured.audio.source"):
                    val = m.get("value")
                    out[k] = val.get("name") if isinstance(val, dict) else val
            return out
    return {}


def capture_pulsesrc_rms(explicit_device=None, num_buffers=12):
    args = [
        "gst-launch-1.0",
        "-q",
        "pulsesrc",
        *([] if explicit_device is None else [f"device={explicit_device}"]),
        "latency-time=20000",
        "buffer-time=40000",
        f"num-buffers={num_buffers}",
        "!",
        "audio/x-raw,format=F32LE,rate=48000,channels=1",
        "!",
        "fdsink",
        "fd=1",
    ]
    res = subprocess.run(args, capture_output=True, timeout=6)
    assert res.returncode == 0, f"pulsesrc failed: {res.stderr.decode()}"
    count = len(res.stdout) // 4
    assert count > 0, "pulsesrc captured 0 samples"
    samples = struct.unpack(f"<{count}f", res.stdout[: count * 4])
    return math.sqrt(sum(s * s for s in samples) / count)


def capture_pw_record_rms():
    res = subprocess.run(
        ["timeout", "0.5", "pw-record", "--rate=48000", "--channels=1", "--format=f32", "--target=nexting-mic", "-"],
        capture_output=True,
    )
    raw = res.stdout[44:] if len(res.stdout) > 44 else b""
    count = len(raw) // 4
    assert count > 0, f"pw-record captured 0 samples (err={res.stderr.decode()})"
    samples = struct.unpack(f"<{count}f", raw[: count * 4])
    return math.sqrt(sum(s * s for s in samples) / count)


def capture_libpulse_simple_default_rms():
    lib = ctypes.CDLL("libpulse-simple.so.0")

    class Spec(ctypes.Structure):
        _fields_ = [("format", ctypes.c_int), ("rate", ctypes.c_uint32), ("channels", ctypes.c_uint8)]

    spec = Spec(5, 48000, 1)  # PA_SAMPLE_FLOAT32LE
    err = ctypes.c_int(0)
    lib.pa_simple_new.restype = ctypes.c_void_p
    stream = lib.pa_simple_new(None, b"nexting-test", 2, None, b"record", ctypes.byref(spec), None, None, ctypes.byref(err))
    assert stream, f"pa_simple_new failed err={err.value}"
    try:
        buf = (ctypes.c_float * 9600)()
        rc = lib.pa_simple_read(stream, buf, ctypes.sizeof(buf), ctypes.byref(err))
        assert rc == 0, f"pa_simple_read failed err={err.value}"
        return math.sqrt(sum(buf[i] * buf[i] for i in range(9600)) / 9600)
    finally:
        lib.pa_simple_free(stream)


def encode_mic_frame(obj):
    return b"\x01" + json.dumps(obj, separators=(",", ":")).encode("utf-8")


def decode_mic_frame(raw):
    assert raw and raw[0] == 1, f"unexpected frame prefix: {raw[:4]!r}"
    return json.loads(raw[1:].decode("utf-8"))


def find_recvonly_audio_mid(sdp_text):
    in_audio = False
    is_recvonly = False
    mid = None
    for raw in sdp_text.splitlines():
        line = raw.strip()
        if line.startswith("m="):
            if in_audio and is_recvonly and mid is not None:
                return mid
            in_audio = line.startswith("m=audio ")
            is_recvonly = False
            mid = None
        elif in_audio:
            if line == "a=recvonly":
                is_recvonly = True
            elif line.startswith("a=mid:"):
                mid = line[6:].strip()
    return mid if (in_audio and is_recvonly and mid is not None) else None


def main():
    binary = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(__file__), "..", "build", "nexting-linux-remote"
    )
    Gst.init(None)

    # Isolate ~/.nexting backup files inside a temp NEXTING_HOME.
    tmp_home = tempfile.mkdtemp(prefix="nexting-mic-e2e-")
    env = os.environ.copy()
    env["NEXTING_HOME"] = tmp_home

    # 1. Verify --probe reports mic.available == true.
    probe_out = subprocess.check_output([binary, "--probe"], env=env, text=True)
    probe = json.loads(probe_out)
    print("PROBE:", probe)
    assert probe.get("mic", {}).get("available") is True, f"mic probe unavailable: {probe}"

    # 2. Spawn host native worker in `purpose: "mic"` mode.
    host = subprocess.Popen(
        [binary, "--serve"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        text=True,
        bufsize=1,
    )

    session_id = str(uuid.uuid4())
    identity = {"accountId": "acct-test", "sessionId": session_id, "generation": "gen1", "version": 1}
    req_counter = [0]
    events = []
    events_cv = threading.Condition()

    def send_host(msg_type, **fields):
        req_counter[0] += 1
        req_id = f"req_{req_counter[0]}"
        row = {**identity, "type": msg_type, "requestId": req_id, **fields}
        host.stdin.write(json.dumps(row) + "\n")
        host.stdin.flush()
        return req_id

    def reader():
        for line in host.stdout:
            line = line.strip()
            if not line:
                continue
            ev = json.loads(line)
            with events_cv:
                events.append(ev)
                events_cv.notify_all()

    threading.Thread(target=reader, daemon=True).start()

    def wait_event(pred, timeout=8.0):
        deadline = time.monotonic() + timeout
        with events_cv:
            while True:
                for i, ev in enumerate(events):
                    if pred(ev):
                        return events.pop(i)
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError(f"Timed out waiting for event; seen={events}")
                events_cv.wait(timeout=rem)

    # Capture original PipeWire default source before test begins.
    orig_meta = default_audio_source()
    orig_default = orig_meta.get("default.audio.source")
    assert orig_default != "nexting-mic", f"Unexpected pre-existing nexting-mic default: {orig_meta}"
    print("ORIGINAL DEFAULT SOURCE:", orig_default)

    busy_holder = None
    ctrl_pipe = None
    loop = GLib.MainLoop()
    loop_thread = threading.Thread(target=loop.run, daemon=True)
    loop_thread.start()

    try:
        r_create = send_host("peer.create", role="host", purpose="mic", iceServers=[], autoSwitchDefaultInput=True)
        ev_created = wait_event(lambda e: e.get("requestId") == r_create)
        assert ev_created["type"] == "peer.created", ev_created

        r_offer = send_host("peer.offer")
        ev_offer = wait_event(lambda e: e.get("requestId") == r_offer)
        assert ev_offer["type"] == "peer.description" and ev_offer["descriptionType"] == "offer"
        offer_sdp = ev_offer["sdp"]
        assert "m=video " not in offer_sdp, "micOnly offer must not contain m=video!"
        assert "opus/48000/2" in offer_sdp.lower(), (
            f"RFC 7587 opus/48000/2 missing from offer SDP:\n{offer_sdp}"
        )
        mic_mid = find_recvonly_audio_mid(offer_sdp)
        assert mic_mid is not None, f"No recvonly audio mid in offer:\n{offer_sdp}"
        print(f"OFFER OK: recvonly audio mid={mic_mid}, opus/48000/2 present")

        # Build GStreamer controller peer that sends 440 Hz Opus RTP on the offer's recvonly m-line.
        def pwait(elem, signal_name, arg):
            prom = Gst.Promise.new()
            elem.emit(signal_name, arg, prom)
            assert prom.wait() == Gst.PromiseResult.REPLIED, f"{signal_name} promise failed"
            return prom, prom.get_reply()

        ctrl_pipe = Gst.Pipeline.new("controller")
        ctrl_rtc = Gst.ElementFactory.make("webrtcbin", "rtc")
        ctrl_rtc.props.bundle_policy = GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE
        ctrl_pipe.add(ctrl_rtc)

        tone_bin = Gst.parse_bin_from_description(
            "audiotestsrc name=tone wave=sine freq=440 volume=0.6 is-live=true samplesperbuffer=960 "
            "! audio/x-raw,format=S16LE,rate=48000,channels=1 "
            "! valve name=rtpvalve drop=false "
            "! opusenc bitrate=48000 inband-fec=true "
            "! rtpopuspay pt=112",
            True,
        )
        rtp_valve = tone_bin.get_by_name("rtpvalve")
        ctrl_pipe.add(tone_bin)
        asink = ctrl_rtc.request_pad_simple("sink_0")
        assert tone_bin.get_static_pad("src").link(asink) == Gst.PadLinkReturn.OK
        asink.get_property("transceiver").set_property(
            "direction", GstWebRTC.WebRTCRTPTransceiverDirection.SENDONLY
        )

        mic_msgs = []
        mic_cv = threading.Condition()
        mic_dc_holder = [None]
        ctrl_connected = threading.Event()

        offer_mids = [line.strip()[6:] for line in offer_sdp.splitlines() if line.strip().startswith("a=mid:")]

        def on_ctrl_ice(_rtc, mline, cand):
            if cand and mline < len(offer_mids):
                send_host("peer.addCandidate", sdpMLineIndex=mline, sdpMid=offer_mids[mline], candidate=cand)

        def on_ctrl_state(rtc, _pspec):
            st = rtc.get_property("connection-state")
            if st == GstWebRTC.WebRTCPeerConnectionState.CONNECTED:
                ctrl_connected.set()

        def on_ctrl_dc(_rtc, ch):
            if ch.get_property("label") != "remote-mic":
                return
            mic_dc_holder[0] = ch

            def on_data(_ch, gbytes):
                raw = gbytes.get_data()
                msg = decode_mic_frame(raw)
                with mic_cv:
                    mic_msgs.append(msg)
                    mic_cv.notify_all()

            ch.connect("on-message-data", on_data)

        ctrl_rtc.connect("on-ice-candidate", on_ctrl_ice)
        ctrl_rtc.connect("notify::connection-state", on_ctrl_state)
        ctrl_rtc.connect("on-data-channel", on_ctrl_dc)
        assert ctrl_pipe.set_state(Gst.State.PLAYING) != Gst.StateChangeReturn.FAILURE

        # Wait until tone_bin produces negotiated RTP caps before answering.
        cap_deadline = time.monotonic() + 5.0
        while time.monotonic() < cap_deadline and tone_bin.get_static_pad("src").get_current_caps() is None:
            time.sleep(0.02)
        assert tone_bin.get_static_pad("src").get_current_caps() is not None, "controller Opus caps missing"

        # Forward host candidates to controller.
        def cand_forwarder():
            while host.poll() is None:
                try:
                    ev = wait_event(lambda e: e.get("type") == "peer.candidate", timeout=0.2)
                    ctrl_rtc.emit("add-ice-candidate", ev["sdpMLineIndex"], ev["candidate"])
                except TimeoutError:
                    pass

        threading.Thread(target=cand_forwarder, daemon=True).start()

        # Apply offer on controller & create answer (matching audio-pipeline-test.py ownership discipline).
        _, parsed_offer = GstSdp.SDPMessage.new()
        assert GstSdp.sdp_message_parse_buffer(offer_sdp.encode(), parsed_offer) == GstSdp.SDPResult.OK
        pwait(ctrl_rtc, "set-remote-description",
              GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, parsed_offer))
        _ap, arep = pwait(ctrl_rtc, "create-answer", None)
        ans_desc = arep.get_value("answer")
        ans_text = ans_desc.sdp.as_text()
        pwait(ctrl_rtc, "set-local-description", ans_desc)
        del arep, _ap
        r_set = send_host("peer.setDescription", descriptionType="answer", sdp=ans_text)
        ev_applied = wait_event(lambda e: e.get("requestId") == r_set)
        assert ev_applied["type"] == "peer.descriptionApplied", ev_applied

        assert ctrl_connected.wait(timeout=8.0), "WebRTC peers failed to connect!"

        def wait_mic_msg(pred, timeout=6.0):
            deadline = time.monotonic() + timeout
            with mic_cv:
                while True:
                    for i, m in enumerate(mic_msgs):
                        if pred(m):
                            return mic_msgs.pop(i)
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        raise TimeoutError(f"Timed out waiting for mic msg; seen={mic_msgs}")
                    mic_cv.wait(timeout=rem)

        # 3. Phase 1 (P1 Connected & Muted): MUST NOT switch on connect; keep original default untouched!
        hello = wait_mic_msg(lambda m: m.get("type") == "mic.hello")
        print("HELLO (P1 IDLE):", hello)
        assert hello["driverState"] == "ready"
        assert hello["deviceName"] == "Nexting Mic"
        assert hello["supportsHotkey"] is False
        assert hello["defaultInputIsNextingMic"] is False, f"P1 must NOT switch while idle: {hello}"
        assert hello["defaultInputAutoSwitched"] is False, f"P1 must NOT auto-switch on connect: {hello}"
        assert hello["defaultInputBusy"] is False
        assert default_audio_source().get("default.audio.source") == orig_default, (
            f"Original default source mutated on connect: {default_audio_source()}"
        )

        backup_file = os.path.join(tmp_home, "remote-host", "default-input-backup.json")
        assert not os.path.exists(backup_file), "backup file must NOT be written while connected & muted!"

        # Fail-closed check while muted (440 Hz RTP already flowing): direct capture from nexting-mic == 0.000000!
        rms_muted = capture_pulsesrc_rms(explicit_device="nexting-mic")
        print(f"PHASE 1 (CONNECTED & MUTED): default={default_audio_source().get('default.audio.source')} rms={rms_muted:.6f}")
        assert rms_muted < 1e-6, f"Audio leaked while muted! rms={rms_muted}"

        # 4. Phase 2 (P1 Unconditional Speak Start even while original mic has an active local capture stream!):
        if orig_default and orig_default != "auto_null":
            busy_holder = subprocess.Popen(
                ["pw-record", "--rate=48000", "--channels=1", "--format=f32", f"--target={orig_default}", "/dev/null"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            time.sleep(0.25)

        dc = mic_dc_holder[0]
        assert dc is not None
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-live-1", "open": True, "mode": "ptt"
        })))
        st_live = wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("gateState") == "streaming")
        print("LIVE STATUS (TAKE 1):", st_live)
        assert st_live["defaultInputIsNextingMic"] is True, f"P1 failed to switch on speak start: {st_live}"
        assert st_live["defaultInputAutoSwitched"] is True, f"P1 autoSwitched hint false: {st_live}"
        assert default_audio_source().get("default.audio.source") == "nexting-mic"
        assert os.path.isfile(backup_file), "default-input-backup.json must be written before switching!"

        if busy_holder is not None:
            busy_holder.terminate()
            busy_holder.wait(timeout=3)
            busy_holder = None

        time.sleep(0.15)
        rms_pw = capture_pw_record_rms()
        rms_pa_def = capture_pulsesrc_rms(explicit_device=None)
        rms_libpa = capture_libpulse_simple_default_rms()
        print(f"PHASE 2 (UNCONDITIONAL LIVE): pw-record={rms_pw:.4f} pulsesrc(DEFAULT)={rms_pa_def:.4f} libpulse-simple={rms_libpa:.4f}")
        assert rms_pw > 0.15, f"pw-record RMS too low: {rms_pw}"
        assert rms_pa_def > 0.15, f"pulsesrc DEFAULT RMS too low: {rms_pa_def}"
        assert rms_libpa > 0.15, f"libpulse-simple RMS too low: {rms_libpa}"

        # 5. Phase 3 (Rapid Back-to-Back PTT inside 180 ms grace -> ZERO FLAP!):
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-live-1", "open": False, "mode": "ptt"
        })))
        wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("gateState") == "muted")
        time.sleep(0.06)  # well inside 180 ms grace
        assert default_audio_source().get("default.audio.source") == "nexting-mic", (
            "Default source flapped away before 180 ms grace!"
        )
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-live-2", "open": True, "mode": "ptt"
        })))
        st_live2 = wait_mic_msg(
            lambda m: m.get("type") == "mic.status"
            and m.get("gateState") == "streaming"
            and m.get("activeTakeId") == "take-live-2"
        )
        time.sleep(0.22)  # past original 180 ms deadline -> must STILL be nexting-mic!
        assert default_audio_source().get("default.audio.source") == "nexting-mic", (
            "Cancelled 180 ms grace timer still fired during take-live-2!"
        )
        rms_rapid = capture_pulsesrc_rms(explicit_device=None, num_buffers=8)
        print(f"PHASE 3 (RAPID RE-PRESS ZERO FLAP): take2={st_live2.get('activeTakeId')} rms={rms_rapid:.4f}")
        assert rms_rapid > 0.15, f"Rapid re-press audio too low: {rms_rapid}"

        # 6. Phase 4 (Normal Speak End -> 180 ms Tail-Restore Grace Auto-Restore!):
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-live-2", "open": False, "mode": "ptt"
        })))
        wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("gateState") == "muted")
        st_restored = wait_mic_msg(
            lambda m: m.get("type") == "mic.status"
            and m.get("gateState") == "muted"
            and m.get("defaultInputIsNextingMic") is False
            and m.get("defaultInputAutoSwitched") is False,
            timeout=3.0,
        )
        meta_after_grace = default_audio_source()
        print("PHASE 4 (180ms GRACE AUTO-RESTORE):", meta_after_grace, st_restored)
        assert meta_after_grace.get("default.audio.source") == orig_default, (
            f"Did not auto-restore to {orig_default}: {meta_after_grace}"
        )
        assert not os.path.exists(backup_file), "backup file should be deleted after auto-restore!"

        # 7. Phase 5 (Second take after restore + 80 ms Watchdog + Immediate 0 ms Host-Mute Restore!):
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-live-3", "open": True, "mode": "latch"
        })))
        wait_mic_msg(
            lambda m: m.get("type") == "mic.status"
            and m.get("gateState") == "streaming"
            and m.get("activeTakeId") == "take-live-3"
        )
        assert default_audio_source().get("default.audio.source") == "nexting-mic"

        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.keepalive", "v": 1, "takeId": "take-live-3", "seq": 1
        })))

        # 80 ms silence watchdog: drop RTP while gate stays open -> output must go silent!
        rtp_valve.set_property("drop", True)
        time.sleep(0.20)
        rms_watchdog = capture_pulsesrc_rms(explicit_device=None, num_buffers=8)
        print(f"PHASE 5a (80ms WATCHDOG SILENCE): rms={rms_watchdog:.6f}")
        assert rms_watchdog < 1e-6, f"80ms watchdog failed to zero audio! rms={rms_watchdog}"

        # Resume RTP -> audio recovers!
        rtp_valve.set_property("drop", False)
        time.sleep(0.15)
        rms_recovered = capture_pulsesrc_rms(explicit_device=None, num_buffers=8)
        print(f"PHASE 5b (RECOVERED): rms={rms_recovered:.4f}")
        assert rms_recovered > 0.15, f"Audio did not recover after RTP resumed: {rms_recovered}"

        # Host local mute via peer.micControl: closes gate with reason=host_muted AND restores immediately (0 ms grace)!
        t_mute_start = time.monotonic()
        r_mute = send_host("peer.micControl", action="mute")
        ev_muted = wait_event(lambda e: e.get("requestId") == r_mute)
        assert ev_muted["type"] == "peer.micControlApplied" and ev_muted["applied"] is True
        st_muted = wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("reason") == "host_muted")
        t_mute_done = time.monotonic()
        meta_post_mute = default_audio_source()
        print(f"PHASE 5c (HOST MUTE 0ms RESTORE in {(t_mute_done - t_mute_start)*1000:.0f}ms):", meta_post_mute, st_muted)
        assert meta_post_mute.get("default.audio.source") == orig_default, (
            f"Host mute did not immediately restore original default: {meta_post_mute}"
        )
        assert not os.path.exists(backup_file), "backup file survived host mute restore!"
        rms_post_mute = capture_pulsesrc_rms(explicit_device="nexting-mic", num_buffers=8)
        assert rms_post_mute < 1e-6, f"Audio leaked after host mute: {rms_post_mute}"

        # 8. Phase 6 (Manual Pin Override -> stays pinned across speak end, restores immediately on restoreDefaultInput):
        r_pin = send_host("peer.micControl", action="switchDefaultInput")
        ev_pin = wait_event(lambda e: e.get("requestId") == r_pin)
        assert ev_pin["type"] == "peer.micControlApplied" and ev_pin["applied"] is True
        assert default_audio_source().get("default.audio.source") == "nexting-mic"

        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-pin-1", "open": True, "mode": "ptt"
        })))
        wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("activeTakeId") == "take-pin-1")
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-pin-1", "open": False, "mode": "ptt"
        })))
        wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("gateState") == "muted")
        time.sleep(0.35)  # well past 180 ms grace -> manual pin MUST stay active!
        assert default_audio_source().get("default.audio.source") == "nexting-mic", (
            "Manual pin was unexpectedly restored after speak end!"
        )
        r_unpin = send_host("peer.micControl", action="restoreDefaultInput")
        ev_unpin = wait_event(lambda e: e.get("requestId") == r_unpin)
        assert ev_unpin["type"] == "peer.micControlApplied" and ev_unpin["applied"] is True
        assert default_audio_source().get("default.audio.source") == orig_default, (
            "Manual restoreDefaultInput did not restore original mic!"
        )
        print("PHASE 6 (MANUAL PIN & RESTORE): PASS")

        # 9. Phase 7 (SIGKILL crash teardown mid-take + startup backup recovery):
        # Open a live take so nexting-mic is temporarily default with backup file on disk.
        dc.emit("send-data", GLib.Bytes.new(encode_mic_frame({
            "type": "mic.gate", "v": 1, "takeId": "take-crash-1", "open": True, "mode": "latch"
        })))
        wait_mic_msg(lambda m: m.get("type") == "mic.status" and m.get("activeTakeId") == "take-crash-1")
        assert os.path.isfile(backup_file), "backup file expected during live take before SIGKILL"
        host.send_signal(signal.SIGKILL)
        host.wait(timeout=3)
        time.sleep(0.4)
        assert not has_nexting_node(), "nexting-mic leaked after SIGKILL!"
        print("PHASE 7a (SIGKILL TEARDOWN): nexting-mic vanished immediately!")

        # Backup still exists from the SIGKILL'd host; starting a fresh peer must recover & delete it!
        assert os.path.isfile(backup_file), "backup file expected before crash recovery"
        host2 = subprocess.Popen(
            [binary, "--serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=env, text=True, bufsize=1
        )
        try:
            s2 = str(uuid.uuid4())
            host2.stdin.write(json.dumps({
                "accountId": "acct-test", "sessionId": s2, "generation": "gen2", "version": 1,
                "type": "peer.create", "requestId": "r1", "role": "host", "purpose": "mic",
                "iceServers": [], "autoSwitchDefaultInput": False
            }) + "\n")
            host2.stdin.flush()
            line = host2.stdout.readline()
            assert "peer.created" in line, f"unexpected host2 response: {line}"
            time.sleep(0.3)
            assert not os.path.exists(backup_file), "stale backup was not cleaned on startup recovery!"
            meta = default_audio_source()
            print("PHASE 7b (STARTUP RECOVERY): meta=", meta)
            assert meta.get("default.configured.audio.source") != "nexting-mic", f"stale configured default survived: {meta}"
        finally:
            host2.stdin.close()
            host2.wait(timeout=3)
            time.sleep(0.2)
            assert not has_nexting_node(), "host2 nexting-mic still present after graceful close!"

        print("REMOTE_MIC_PIPELINE_TEST: ALL P1 PHASES PASSED!")
    finally:
        if busy_holder is not None and busy_holder.poll() is None:
            busy_holder.terminate()
            busy_holder.wait(timeout=3)
        if ctrl_pipe:
            ctrl_pipe.set_state(Gst.State.NULL)
        loop.quit()
        if host.poll() is None:
            host.kill()
            host.wait()
        subprocess.run(["pw-metadata", "-d", "0", "default.configured.audio.source"], capture_output=True)
        shutil.rmtree(tmp_home, ignore_errors=True)


if __name__ == "__main__":
    main()
