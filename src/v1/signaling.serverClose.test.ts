/**
 * @jest-environment node
 */
// Exercises the real rpc-websockets client (no mock) against a local server, because
// the bug only shows up with the library's real ordering: it clears its socket and
// "ready" flag synchronously on close, then emits "close" on the next tick.
import { AddressInfo } from "net";
import { Server } from "rpc-websockets";
import Signaling from "./signaling";
import { DiagnosticsBatcher } from "./diagnostics";
import logger from "../logging";

describe("Signaling server-initiated close", () => {
  let server: Server;

  beforeEach(async () => {
    server = new Server({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => server.on("listening", resolve));
    server.register("setMediaPreferences", () => ({}));
  });

  afterEach(async () => {
    await server.close();
  });

  // A gateway that does not know recoverSession answers "method not found". The SDK then sets the
  // session up again on that same connection, as the same device, and carries on.
  test("R-43 with the real client: a close after setup starts a recovery, and a gateway without recoverSession is set up again on that connection as the same device", async () => {
    const errorSpy = jest.spyOn(logger, "error");
    const port = (server.wss.address() as AddressInfo).port;
    const urls: string[] = [];
    const sockets: any[] = [];
    server.on("connection", (socket: any, request: any) => {
      urls.push(request.url);
      sockets.push(socket);
      socket.send(JSON.stringify({ notification: "ready", params: { endpointId: "e-test" } }));
    });

    // With a real batcher: the session ends between attempts, with no socket, and must still stop it
    const signaling = new Signaling(new DiagnosticsBatcher());
    const events: string[] = [];
    for (const name of ["connectionLost", "sessionEnded", "fatalError", "init", "ready"]) {
      signaling.on(name, () => events.push(name));
    }
    const recovered = new Promise((resolve) => signaling.once("recovered", resolve));
    // The session counts as established when "init" first fires. The close must come after that:
    // one that arrives while the session is still being set up is a connect failure, not a loss.
    const established = new Promise((resolve) => signaling.once("init", resolve));
    // A short window, so the attempts stop soon after the test: a disconnect() made while recovering
    // waits for the session to come back, or for the window to end, before it lets go
    await signaling.connect({ endpointToken: "t" }, { websocketUrl: `ws://127.0.0.1:${port}`, recoveryAttemptIntervalMs: 50, recoveryWindowMs: 500 });
    await established;

    // Close the way the gateway does on a heartbeat timeout, once the session is set up.
    sockets[0].close(1000);
    const result: any = await recovered;

    const param = (url: string, name: string) => new URL(url, "ws://x").searchParams.get(name);
    expect(urls.map((url) => param(url, "recover"))).toEqual([null, "1"]);
    expect(new Set(urls.map((url) => param(url, "uniqueId"))).size).toBe(1);
    expect(result.recovered).toBe(true);
    // The gateway's ready on the second connection is not passed on: the app was told once
    expect(events).toEqual(["ready", "init", "connectionLost"]);
    expect(errorSpy).not.toHaveBeenCalled();
    const stopped = new Promise((resolve) => signaling.once("disconnected", resolve));
    signaling.disconnect();
    await stopped;
    expect(events).not.toContain("fatalError");
    errorSpy.mockRestore();
  });

  // Before the session is set up, a 1001 is still retried by rpc-websockets itself.
  test("R-14 with the real client: a 1001 during setup is retried as today, and disconnect() cancels that retry", async () => {
    const port = (server.wss.address() as AddressInfo).port;
    // Never answered, so the session is still being set up when the close arrives
    server.register("setMediaPreferences", () => new Promise(() => {}));
    let connections = 0;
    server.on("connection", (socket: any) => {
      connections++;
      socket.send(JSON.stringify({ notification: "ready", params: { endpointId: "e-test" } }));
      if (connections === 1) {
        setTimeout(() => socket.close(1001), 50);
      }
    });

    const signaling = new Signaling(new DiagnosticsBatcher());
    await signaling.connect({ endpointToken: "t" }, { websocketUrl: `ws://127.0.0.1:${port}` });
    await new Promise((resolve) => setTimeout(resolve, 100));
    signaling.disconnect();

    // Past rpc-websockets' default 1s reconnect interval.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(connections).toBe(1);
  });
});
