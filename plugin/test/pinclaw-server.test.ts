import { serverContract } from "./server-contract.js";

serverContract(async () => (await import("../src/ws-server.js")).PinclawWsServer);
