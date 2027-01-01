#!/usr/bin/env python3
"""Pinned-source, logging-only extension: encoder RTP -> wire RTP offset.
No media, congestion-control or packet-format changes. Optional protobuf field
100 in legacy VideoSendConfig; emitted once per SSRC/offset, not every frame.
"""
import sys
from pathlib import Path
root=Path(sys.argv[1])
def replace(path,old,new):
    file=root/path;text=file.read_text()
    if new in text:return
    if text.count(old)!=1:raise RuntimeError('pinned_source_mismatch:'+path)
    file.write_text(text.replace(old,new))
replace('logging/rtc_event_log/rtc_stream_config.h','  uint32_t local_ssrc = 0;',
'''  bool nexting_has_timestamp_offset = false;
  uint32_t nexting_timestamp_offset = 0;
  uint32_t local_ssrc = 0;''')
replace('logging/rtc_event_log/rtc_stream_config.cc','  return local_ssrc == other.local_ssrc',
'''  return nexting_has_timestamp_offset == other.nexting_has_timestamp_offset &&
         nexting_timestamp_offset == other.nexting_timestamp_offset &&
         local_ssrc == other.local_ssrc''')
replace('logging/rtc_event_log/rtc_event_log.proto','message VideoSendConfig {',
'''message VideoSendConfig {
  // Nexting diagnostic build: modulo-2^32 encoder-to-wire RTP offset.
  optional uint32 nexting_timestamp_offset = 100;''')
replace('logging/rtc_event_log/encoder/rtc_event_log_encoder_legacy.cc','  sender_config->add_ssrcs(event.config().local_ssrc);',
'''  sender_config->add_ssrcs(event.config().local_ssrc);
  if (event.config().nexting_has_timestamp_offset) {
    sender_config->set_nexting_timestamp_offset(event.config().nexting_timestamp_offset);
  }''')
replace('call/rtp_video_sender.h','  const Environment env_;',
'''  std::map<uint32_t, uint32_t> nexting_logged_offsets_ RTC_GUARDED_BY(mutex_);
  const Environment env_;''')
replace('call/rtp_video_sender.cc','#include "call/rtp_video_sender.h"',
'''#include "call/rtp_video_sender.h"
#include "api/rtc_event_log/rtc_event_log.h"
#include "logging/rtc_event_log/events/rtc_event_video_send_stream_config.h"
#include "logging/rtc_event_log/rtc_stream_config.h"''')
replace('call/rtp_video_sender.cc','  // RTCPSender has it\'s own copy of the timestamp offset, added in',
'''  if (env_.field_trials().IsEnabled("Nexting-RtpFrameMapping")) {
    const uint32_t ssrc = rtp_config_.ssrcs[simulcast_index];
    const uint32_t offset = rtp_streams_[simulcast_index].rtp_rtcp->StartTimestamp();
    auto found = nexting_logged_offsets_.find(ssrc);
    if (found == nexting_logged_offsets_.end() || found->second != offset) {
      nexting_logged_offsets_[ssrc] = offset;
      rtclog::StreamConfig mapping;
      mapping.local_ssrc = ssrc;
      mapping.nexting_has_timestamp_offset = true;
      mapping.nexting_timestamp_offset = offset;
      env_.event_log().Log(std::make_unique<RtcEventVideoSendStreamConfig>(std::make_unique<rtclog::StreamConfig>(mapping)));
    }
  }

  // RTCPSender has it's own copy of the timestamp offset, added in''')
# The rtp_sender target already uses the event-log API; add concrete event defs.
p=root/'call/BUILD.gn';text=p.read_text();at=text.index('"rtp_video_sender.cc"');dep=text.index('"../api/rtc_event_log",',at)
addition='"../api/rtc_event_log",\n    "../logging:rtc_event_video",\n    "../logging:rtc_stream_config",'
if addition not in text[at:]:text=text[:dep]+text[dep:].replace('"../api/rtc_event_log",',addition,1);p.write_text(text)
