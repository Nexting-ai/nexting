# Nexting desktop and mobile parts

Parts of the full Nexting clients. Folders keep the same inner structure as in
the product, so one source serves both.

| Folder | What it is | Where it builds |
| --- | --- | --- |
| [desktop](desktop/) | Community workspace with a local relay, terminal, session history, scheduler and phone pairing | `npm run self-build -- mac` on macOS |
| [mac](mac/) | On-device speech helper and tests | Swift, macOS 26 SDK or newer |
| [ios](ios/) | Community sessions, tasks, scoped approvals and reports | `npm run self-build -- ios-community` on macOS |
| [android](android/) | Native sessions, tasks, scoped approvals and reports | `npm run self-build -- android-community` with the Android SDK |
| [clients/windows-remote-native](clients/windows-remote-native/) | Remote control worker for Windows | Windows x64 with MSVC |
| [clients/linux-remote-native](clients/linux-remote-native/) | Remote control host for Linux (GStreamer, desktop portals) | Linux with `make` |
| [clients/windows-computer-use-native](clients/windows-computer-use-native/) | Reads and operates Windows app controls for a local agent | Windows with MSVC |
| [clients/windows-device-process](clients/windows-device-process/) | Starts a command on Windows and ends its whole process tree | Windows with MSVC |
| [clients/nexting-origin](clients/nexting-origin/) | Connects to your service only after the certificate chain is verified, also where DNS answers are wrong | Node.js 22 or newer, no dependencies |
| [clients/hermes-bridge](clients/hermes-bridge/) | Connects a local OpenAI-compatible server to a relay. [`packages/relay`](../../packages/relay/) does not speak its relay protocol yet, so for now you need your own relay for it. | Node.js 22 or newer |
| [windows/NextingMicDriver/include](windows/NextingMicDriver/include/) | Interface header of the virtual microphone driver. The driver is not here yet. | header only |

The Mac remote worker is built from [`packages/remote-protocol`](../../packages/remote-protocol/).
