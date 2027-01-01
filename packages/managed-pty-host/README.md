# Managed terminal host

Run a local user daemon with a separate state directory.

## Quick Verification
```sh
npm ci
npm run prepare:pty   # macOS darwin spawn-helper +x
npm run typecheck
npm run build
npm test
```

## CLI Dogfooding
```sh
node dist/cli.js spawn --cols 132 --rows 36 --engine shell -- /bin/zsh -l
node dist/cli.js ls
node dist/cli.js attach <ptyId>    # Ctrl+] detaches while keeping PTY alive
node dist/cli.js observe <ptyId>   # Read-only; never resizes or steals control
node dist/cli.js send <ptyId> "echo hello"
node dist/cli.js read <ptyId>
node dist/cli.js stop <ptyId>
node dist/cli.js shutdown
```
