# Apps you build yourself

Open-source client source code that pairs directly with your own relay or Connect bootstrap service. These builds have their own signing identity and storage, completely separate from the official Nexting apps and requiring no account.

| App | State |
| --- | --- |
| [ios/](ios/) | Standalone SwiftUI iPhone client with per-engine conversation views. Built and tested in the iOS Simulator; see the [phone connection guide](../docs/getting-started/connect-phone.md#build-the-phone-clients). |
| [android/](android/) | Experimental Android client source. |
| [nexting/](nexting/README.md) | Parts of the full desktop and mobile clients, for now the remote control helpers for Windows and Linux and two bridge parts. |
| [web/](web/README.md) | Zero-install browser client for a self-hosted relay or Connect edge, plus the shared E2EE protocol library embedded by the iPhone client. |
