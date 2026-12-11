# Computer launcher and deployment

The [computer launcher](computer.mjs) is the standalone entry point on the user’s computer. It finds installed Agents, starts their bridges and offers a pairing code. The [computer helpers](computer-lib.mjs) and [hosted pairing implementation](hosted.mjs) support this flow.

For a relay on your own server, start with the [Compose file](../compose.yaml). For a relay serving multiple computers, see the [hosted deployment template](hosted/) and [hosted relay guide](../docs/getting-started/connect-phone.md). These examples use the operator’s own domain and credentials.

The full Nexting desktop application, its account interface and its product update service stay in the commercial product. The [phone connection guide](../docs/getting-started/connect-phone.md) uses the standalone launcher.
