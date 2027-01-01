#pragma once

// Shared user-mode / kernel-mode ABI for the Nexting Mic private feeder
// KMDF Control Device (`\\.\NextingMicFeeder`).
//
// Requirements:
// - Strictly pointer-free fixed-width fields so x64-emulated user-mode callers
//   (e.g. Prism on Windows 11 ARM64) match the native ARM64 kernel layout
//   byte-for-byte without Wow64 thunking.
// - Exclusively METHOD_BUFFERED IOCTLs (no raw user pointers / TOCTOU hazards).

#if defined(_KERNEL_MODE)
#include <ntdef.h>
#include <devioctl.h>
typedef UINT32 NextingMicU32;
typedef UINT64 NextingMicU64;
typedef INT16 NextingMicI16;
#elif defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <winioctl.h>
#include <stdint.h>
typedef uint32_t NextingMicU32;
typedef uint64_t NextingMicU64;
typedef int16_t NextingMicI16;
#else
#include <stddef.h>
#include <stdint.h>
typedef uint32_t NextingMicU32;
typedef uint64_t NextingMicU64;
typedef int16_t NextingMicI16;
#ifndef CTL_CODE
#define METHOD_BUFFERED 0u
#define FILE_READ_DATA 0x0001u
#define FILE_WRITE_DATA 0x0002u
#define CTL_CODE(DeviceType, Function, Method, Access) \
  (((NextingMicU32)(DeviceType) << 16) | ((NextingMicU32)(Access) << 14) | \
   ((NextingMicU32)(Function) << 2) | ((NextingMicU32)(Method)))
#endif
#endif

#define NEXTING_MIC_DRIVER_MAJOR 1u
#define NEXTING_MIC_DRIVER_MINOR 0u
#define NEXTING_MIC_DRIVER_PATCH 0u

#define NEXTING_MIC_ABI_VERSION 1u
#define NEXTING_MIC_SAMPLE_RATE 48000u
#define NEXTING_MIC_FEEDER_CHANNELS 1u
#define NEXTING_MIC_RING_FRAMES 65536u
#define NEXTING_MIC_MAX_WRITE_FRAMES 1920u
#define NEXTING_MIC_STALE_TIMEOUT_MS 80u

// Hardware ID & Control Device names.
#define NEXTING_MIC_HARDWARE_ID_W L"ROOT\\NextingMic"
#define NEXTING_MIC_FRIENDLY_NAME_W L"Nexting Mic"
#define NEXTING_MIC_NT_DEVICE_NAME_W L"\\Device\\NextingMicFeeder"
#define NEXTING_MIC_DOS_SYMLINK_W L"\\DosDevices\\NextingMicFeeder"
#define NEXTING_MIC_WIN32_DEVICE_PATH_W L"\\\\.\\NextingMicFeeder"

// Vendor-reserved Win32 device type (>= 0x8000).
#define NEXTING_MIC_DEVICE_TYPE 0x8478u

// Write 48 kHz mono int16 PCM frames (1..1920 frames = <= 40 ms per call).
#define IOCTL_NEXTING_MIC_WRITE_PCM \
  CTL_CODE(NEXTING_MIC_DEVICE_TYPE, 0x801u, METHOD_BUFFERED, FILE_WRITE_DATA)

// Immediately zero ring buffer and clear staleness timestamp (mute/lock/disconnect).
#define IOCTL_NEXTING_MIC_FLUSH \
  CTL_CODE(NEXTING_MIC_DEVICE_TYPE, 0x802u, METHOD_BUFFERED, FILE_WRITE_DATA)

// Read-only health & consumer telemetry (permitted even while writer handle is held).
#define IOCTL_NEXTING_MIC_GET_STATUS \
  CTL_CODE(NEXTING_MIC_DEVICE_TYPE, 0x803u, METHOD_BUFFERED, FILE_READ_DATA)

#pragma pack(push, 8)

typedef struct _NEXTING_MIC_WRITE_PCM_HEADER {
  NextingMicU32 Version;     // Must be NEXTING_MIC_ABI_VERSION (1)
  NextingMicU32 SampleRate;  // Must be NEXTING_MIC_SAMPLE_RATE (48000)
  NextingMicU32 Channels;    // Must be NEXTING_MIC_FEEDER_CHANNELS (1)
  NextingMicU32 FrameCount;  // 1..NEXTING_MIC_MAX_WRITE_FRAMES (1920)
  NextingMicU64 Sequence;    // Monotonic caller sequence for drop diagnostics
} NEXTING_MIC_WRITE_PCM_HEADER;

typedef struct _NEXTING_MIC_WRITE_PCM_IN {
  NEXTING_MIC_WRITE_PCM_HEADER Header;
  NextingMicI16 Samples[1];  // Variable-length payload: FrameCount * sizeof(int16)
} NEXTING_MIC_WRITE_PCM_IN;

typedef struct _NEXTING_MIC_STATUS_OUT {
  NextingMicU32 Version;               // = NEXTING_MIC_ABI_VERSION (1)
  NextingMicU32 DriverMajor;           // = 1
  NextingMicU32 DriverMinor;           // = 0
  NextingMicU32 DriverPatch;           // = 0
  NextingMicU32 ActiveCaptureStreams;  // > 0 => consumersActive == true
  NextingMicU32 ActiveWriterPid;       // 0 if no writer handle is open
  NextingMicU32 IsStaleSilenced;       // 1 if no fresh audio within 80 ms
  NextingMicU32 Reserved;              // 0
  NextingMicU64 FramesWritten;
  NextingMicU64 FramesRead;
  NextingMicU64 Overruns;
  NextingMicU64 Underruns;
  NextingMicU64 StaleSilenceBlocks;
  NextingMicU64 WriterDisconnectCount;
} NEXTING_MIC_STATUS_OUT;

#pragma pack(pop)

#ifdef __cplusplus
static_assert(sizeof(NEXTING_MIC_WRITE_PCM_HEADER) == 24, "WRITE_PCM header ABI must be 24 bytes");
static_assert(sizeof(NEXTING_MIC_STATUS_OUT) == 80, "STATUS_OUT ABI must be 80 bytes");
#endif
