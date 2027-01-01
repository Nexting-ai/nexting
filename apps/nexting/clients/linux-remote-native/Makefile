CXX ?= c++
PKG_CONFIG ?= pkg-config
PACKAGES = gio-unix-2.0 gstreamer-app-1.0 gstreamer-sdp-1.0 gstreamer-video-1.0 gstreamer-webrtc-1.0
CPPFLAGS += -DGST_USE_UNSTABLE_API -iquote src $(shell $(PKG_CONFIG) --cflags $(PACKAGES))
LDLIBS += $(shell $(PKG_CONFIG) --libs $(PACKAGES))
CXXFLAGS += -std=c++17 -O2 -Wall -Wextra -Werror

.PHONY: all clean test-mic
all: build/nexting-linux-remote

SOURCES = src/main.cpp src/portal.cpp src/peer.cpp src/input.cpp src/terminal.cpp src/terminal_auth.cpp src/clipboard.cpp src/virtual_mic.cpp src/pipewire_control.cpp src/screen_lock.cpp
WIRE_HEADERS = $(addprefix ../windows-remote-native/src/,terminal_protocol.hpp terminal_schema.hpp terminal_buffer.hpp clipboard_protocol.hpp video_adaptive_policy.hpp audio_buffer.hpp)

build/nexting-linux-remote: $(SOURCES) $(wildcard src/*.hpp) $(WIRE_HEADERS)
	mkdir -p build
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(SOURCES) $(LDFLAGS) $(LDLIBS) -o $@

build/remote-mic-policy-test: tests/remote_mic_policy_test.cpp src/pipewire_control.cpp src/remote_mic_wire.hpp src/remote_mic_gate_policy.hpp src/pipewire_control.hpp
	mkdir -p build
	$(CXX) -std=c++17 -O2 -Wall -Wextra -Werror -iquote src tests/remote_mic_policy_test.cpp src/pipewire_control.cpp -o $@

test-mic: build/remote-mic-policy-test
	./build/remote-mic-policy-test

clean:
	$(RM) build/nexting-linux-remote build/remote-mic-policy-test
