import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";

// Shared mock state — must use vi.hoisted so it's available inside the hoisted vi.mock factory
const mocks = vi.hoisted(() => ({
  execFile: vi.fn() as Mock,
  spawn: vi.fn() as Mock,
}));

vi.mock("node:child_process", () => ({
  execFile: mocks.execFile,
  spawn: mocks.spawn,
}));

// Import after mock setup
import {
  SshExecutor,
  SshConnectionError,
  escapeForRemoteShell,
} from "../ssh-executor.js";

// Helper: simulate execFile callback
function simulateExecFile(
  stdout: string | Buffer = "",
  stderr: string | Buffer = "",
  error: (Error & { code?: number | string }) | null = null,
) {
  mocks.execFile.mockImplementation(
    (
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (
        err: Error | null,
        stdout: string | Buffer,
        stderr: string | Buffer,
      ) => void,
    ) => {
      cb(error, stdout, stderr);
    },
  );
}

// Helper: create a mock ChildProcess for spawn
function createMockChildProcess(): ChildProcess & {
  _emit: (event: string, ...args: unknown[]) => void;
} {
  const emitter = new EventEmitter();
  const stdinWrite = vi.fn((_chunk: unknown, _enc?: unknown, cb?: () => void) => {
    if (typeof _enc === "function") (_enc as () => void)();
    else if (cb) cb();
    return true;
  });
  const stdinEnd = vi.fn();
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();

  const proc = Object.assign(emitter, {
    stdin: { write: stdinWrite, end: stdinEnd },
    stdout: stdoutEmitter,
    stderr: stderrEmitter,
    pid: 12345,
    kill: vi.fn(),
    _emit(event: string, ...args: unknown[]) {
      emitter.emit(event, ...args);
    },
  });

  return proc as unknown as ChildProcess & {
    _emit: (event: string, ...args: unknown[]) => void;
  };
}

describe("escapeForRemoteShell", () => {
  it("wraps a simple command in single quotes", () => {
    expect(escapeForRemoteShell("ls -la")).toBe("'ls -la'");
  });

  it("escapes embedded single quotes", () => {
    expect(escapeForRemoteShell("echo 'hello'")).toBe("'echo '\\''hello'\\'''");
  });

  it("handles empty string", () => {
    expect(escapeForRemoteShell("")).toBe("''");
  });

  it("handles special characters", () => {
    const cmd = 'echo "$(whoami)" && rm -rf /';
    const escaped = escapeForRemoteShell(cmd);
    expect(escaped).toBe("'" + cmd + "'");
  });
});

describe("SshExecutor", () => {
  let executor: SshExecutor;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    executor = new SshExecutor({ host: "example.com", user: "admin" });
  });

  describe("getTarget", () => {
    it("returns user@host when user is set", () => {
      expect(executor.getTarget()).toBe("admin@example.com");
    });

    it("returns just host when no user", () => {
      const ex = new SshExecutor({ host: "example.com" });
      expect(ex.getTarget()).toBe("example.com");
    });
  });

  describe("isConnected", () => {
    it("returns false initially", () => {
      expect(executor.isConnected()).toBe(false);
    });

    it("returns true after connect()", async () => {
      simulateExecFile();
      await executor.connect();
      expect(executor.isConnected()).toBe(true);
    });

    it("returns false after disconnect()", async () => {
      simulateExecFile();
      await executor.connect();
      expect(executor.isConnected()).toBe(true);
      await executor.disconnect();
      expect(executor.isConnected()).toBe(false);
    });
  });

  describe("connect", () => {
    it("reuses an existing shared control socket when available", async () => {
      mocks.execFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (
            err: Error | null,
            stdout: string | Buffer,
            stderr: string | Buffer,
          ) => void,
        ) => {
          cb(null, "", "Master running (pid=123)\n");
        },
      );

      await executor.connect();

      expect(mocks.execFile).toHaveBeenCalledTimes(1);
      const [cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      expect(cmd).toBe("ssh");
      expect(args).toContain("-O");
      expect(args).toContain("check");
      expect(executor.isConnected()).toBe(true);
    });

    it("creates ControlMaster with correct args", async () => {
      const missingSocketError = Object.assign(new Error("ssh failed"), {
        code: 255,
      });
      mocks.execFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (
            err: Error | null,
            stdout: string | Buffer,
            stderr: string | Buffer,
          ) => void,
        ) => {
          cb(
            missingSocketError,
            "",
            "Control socket connect(/tmp/missing): No such file or directory\n",
          );
        },
      );
      mocks.execFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (
            err: Error | null,
            stdout: string | Buffer,
            stderr: string | Buffer,
          ) => void,
        ) => {
          cb(null, "", "");
        },
      );

      await executor.connect();

      expect(mocks.execFile).toHaveBeenCalledTimes(2);
      const [cmd, args] = mocks.execFile.mock.calls[1] as [string, string[]];
      expect(cmd).toBe("ssh");

      // Must include ControlMaster args
      expect(args).toContain("-o");
      expect(args).toContain("ControlMaster=auto");
      expect(args).toContain("ControlPersist=600");
      expect(args).toContain("-N");
      expect(args).toContain("-f");
      expect(args).toContain("admin@example.com");

      // ControlPath
      const cpArg = args.find((a: string) => a.startsWith("ControlPath="));
      expect(cpArg).toMatch(/sash-ctl-admin@example\.com-22$/);
    });
    it("uses a custom control persist timeout", async () => {
      const ex = new SshExecutor({
        host: "example.com",
        user: "admin",
        controlPersistSeconds: 180,
      });
      const missingSocketError = Object.assign(new Error("ssh failed"), {
        code: 255,
      });
      mocks.execFile.mockImplementationOnce(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (
            err: Error | null,
            stdout: string | Buffer,
            stderr: string | Buffer,
          ) => void,
        ) => {
          cb(
            missingSocketError,
            "",
            "Control socket connect(/tmp/missing): No such file or directory\n",
          );
        },
      );
      simulateExecFile();

      await ex.connect();

      const [_cmd, args] = mocks.execFile.mock.calls[1] as [string, string[]];
      expect(args).toContain("ControlPersist=180");
    });
  });

  describe("disconnect", () => {
    it("releases the local session by default without closing the shared socket", async () => {
      simulateExecFile();
      await executor.connect();
      mocks.execFile.mockClear();

      simulateExecFile();
      await executor.disconnect();

      expect(mocks.execFile).not.toHaveBeenCalled();
      expect(executor.isConnected()).toBe(false);
    });

    it("sends exit signal to control socket when forced", async () => {
      simulateExecFile();
      await executor.connect();
      mocks.execFile.mockClear();

      simulateExecFile();
      await executor.disconnect({ force: true });

      expect(mocks.execFile).toHaveBeenCalledTimes(1);
      const [cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      expect(cmd).toBe("ssh");
      expect(args).toContain("-O");
      expect(args).toContain("exit");
      expect(args).toContain("admin@example.com");
    });

    it("does nothing if not connected", async () => {
      await executor.disconnect();
      expect(mocks.execFile).not.toHaveBeenCalled();
    });

    it("ignores missing control socket errors during disconnect", async () => {
      simulateExecFile();
      await executor.connect();
      mocks.execFile.mockClear();

      const err = Object.assign(new Error("ssh failed"), { code: 255 });
      simulateExecFile(
        "",
        "Control socket connect(/tmp/missing): No such file or directory\n",
        err,
      );

      await expect(
        executor.disconnect({ force: true }),
      ).resolves.toBeUndefined();
      expect(executor.isConnected()).toBe(false);
    });
  });

  describe("exec", () => {
    it("returns stdout/stderr/exitCode", async () => {
      simulateExecFile("hello world\n", "some warning\n");
      const result = await executor.exec("echo hello");

      expect(result).toEqual({
        stdout: "hello world\n",
        stderr: "some warning\n",
        exitCode: 0,
      });
    });

    it("passes the command escaped in args", async () => {
      simulateExecFile("ok");
      await executor.exec("ls -la /tmp");

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      // Should contain -- bash -c '<escaped>'
      const dashDashIdx = args.indexOf("--");
      expect(dashDashIdx).toBeGreaterThan(-1);
      expect(args[dashDashIdx + 1]).toBe("bash");
      expect(args[dashDashIdx + 2]).toBe("-c");
      expect(args[dashDashIdx + 3]).toBe("'ls -la /tmp'");
    });

    it("includes ControlPath when connected", async () => {
      simulateExecFile();
      await executor.connect();
      mocks.execFile.mockClear();

      simulateExecFile("ok");
      await executor.exec("whoami");

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      expect(args.find((a: string) => a.startsWith("ControlPath="))).toMatch(
        /sash-ctl-admin@example\.com-22$/,
      );
    });

    it("handles commands with special characters", async () => {
      simulateExecFile("root");
      await executor.exec("echo 'hello' && cat /etc/passwd");

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      const dashDashIdx = args.indexOf("--");
      const escaped = args[dashDashIdx + 3];
      // Single quotes should be escaped
      expect(escaped).toBe("'echo '\\''hello'\\'' && cat /etc/passwd'");
    });

    it("returns non-zero exit code from SSH error", async () => {
      const err = Object.assign(new Error("exit 2"), { code: 2 });
      simulateExecFile("", "error output\n", err);

      const result = await executor.exec("exit 2");
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe("error output\n");
    });

    it("exec when not connected still works (direct connection)", async () => {
      // Not calling connect() first
      simulateExecFile("works");
      const result = await executor.exec("echo test");

      expect(result.stdout).toBe("works");
      // Should NOT have ControlPath in args since not connected
      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      const hasControlPath = args.some(
        (a: string) => typeof a === "string" && a.startsWith("ControlPath="),
      );
      expect(hasControlPath).toBe(false);
    });

    describe("with stdin", () => {
      it("pipes content correctly via spawn", async () => {
        const mockProc = createMockChildProcess();
        mocks.spawn.mockReturnValue(mockProc);

        const resultPromise = executor.exec("cat", { stdin: "piped content" });

        // Simulate process completion via EventEmitter events
        mockProc.stdout.emit("data", Buffer.from("piped content"));
        mockProc.stderr.emit("data", Buffer.from(""));
        mockProc._emit("close", 0);

        const result = await resultPromise;
        expect(result.stdout).toBe("piped content");
        expect(result.exitCode).toBe(0);
        expect(mockProc.stdin.write).toHaveBeenCalledWith("piped content");
        expect(mocks.spawn).toHaveBeenCalledTimes(1);

        const [cmd, args] = mocks.spawn.mock.calls[0] as [string, string[]];
        expect(cmd).toBe("ssh");
        expect(args).toContain("admin@example.com");
      });
    });

    describe("timeout", () => {
      it("aborts the command on timeout", async () => {
        // Mock execFile to respond to abort signal, simulating real Node behavior
        mocks.execFile.mockImplementation(
          (
            _cmd: string,
            _args: string[],
            opts: { signal?: AbortSignal },
            cb: (err: Error | null, stdout: string, stderr: string) => void,
          ) => {
            if (opts.signal) {
              opts.signal.addEventListener("abort", () => {
                const err = Object.assign(new Error("aborted"), { code: "ABORT_ERR" });
                cb(err, "", "");
              });
            }
            // Never calls cb on its own — simulates a hanging command
          },
        );

        const resultPromise = executor.exec("sleep 999", { timeout: 50 });

        await expect(resultPromise).rejects.toThrow("Command timed out");
      }, 5_000);
    });
  });

  describe("SSH exit code 255 → connection error", () => {
    it("throws SshConnectionError on exit 255", async () => {
      const err = Object.assign(new Error("ssh failed"), { code: 255 });
      simulateExecFile("", "Connection refused\n", err);

      await expect(executor.exec("test")).rejects.toThrow(SshConnectionError);
      await expect(executor.exec("test")).rejects.toThrow(
        /SSH connection failed/,
      );
    });

    it("throws SshConnectionError on connect with exit 255", async () => {
      const err = Object.assign(new Error("ssh failed"), { code: 255 });
      simulateExecFile("", "Connection refused", err);

      await expect(executor.connect()).rejects.toThrow(SshConnectionError);
    });
  });

  describe("constructor options", () => {
    it("custom port is included in ssh args", async () => {
      const ex = new SshExecutor({ host: "server.io", port: 2222 });
      simulateExecFile("ok");
      await ex.exec("ls");

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      const portIdx = args.indexOf("-p");
      expect(portIdx).toBeGreaterThan(-1);
      expect(args[portIdx + 1]).toBe("2222");
    });

    it("identity file is included in ssh args", async () => {
      const ex = new SshExecutor({
        host: "server.io",
        identity: "/home/user/.ssh/id_ed25519",
      });
      simulateExecFile("ok");
      await ex.exec("ls");

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      const iIdx = args.indexOf("-i");
      expect(iIdx).toBeGreaterThan(-1);
      expect(args[iIdx + 1]).toBe("/home/user/.ssh/id_ed25519");
    });

    it("custom controlPath is used", async () => {
      const ex = new SshExecutor({
        host: "server.io",
        user: "deploy",
        controlPath: "/var/run/my-socket",
      });
      simulateExecFile();
      await ex.connect();

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      expect(args).toContain("ControlPath=/var/run/my-socket");
    });

    it("default controlPath includes user@host:port", async () => {
      const ex = new SshExecutor({
        host: "myhost",
        user: "joe",
        port: 3333,
      });
      simulateExecFile();
      await ex.connect();

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      expect(args.find((a: string) => a.startsWith("ControlPath="))).toMatch(
        /sash-ctl-joe@myhost-3333$/,
      );
    });

    it("default controlPath without user", async () => {
      const ex = new SshExecutor({ host: "bare-host" });
      simulateExecFile();
      await ex.connect();

      const [_cmd, args] = mocks.execFile.mock.calls[0] as [string, string[]];
      expect(args.find((a: string) => a.startsWith("ControlPath="))).toMatch(
        /sash-ctl-bare-host-22$/,
      );
    });
  });

  describe("execBinary", () => {
    it("returns stdout as Buffer", async () => {
      const binaryData = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      mocks.execFile.mockImplementation(
        (
          _cmd: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: Buffer, stderr: Buffer) => void,
        ) => {
          cb(null, binaryData, Buffer.from(""));
        },
      );

      const result = await executor.execBinary("cat /tmp/image.png");
      expect(Buffer.isBuffer(result.stdout)).toBe(true);
      expect(result.stdout).toEqual(binaryData);
      expect(result.exitCode).toBe(0);
    });
  });
});
