#!/usr/bin/env node
import { runAgentCli } from "./index.js";

const code = await runAgentCli(process.argv.slice(2));
if (code !== 0) {
  process.exit(code);
}
