import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import { createMultiSash, createSash } from "../index";
import { SshExecutor } from "../ssh-executor";
import { createSession, parseArgs } from "../cli";
import { loadSashConfig, parseRemoteSpec } from "../remotes";

// --- Mock SshExecutor ---

function createMockExecutor(
  target = "testuser@testhost",
  responses: Record<
    string,
    { stdout: string; stderr: string; exitCode: number }
  > = {},
) {
  const executedCommands: string[] = [];
  let connected = false;

  const executor = {
    connect: vi.fn(async () => {
      connected = true;
    }),
    disconnect: vi.fn(async () => {
      connected = false;
    }),
    exec: vi.fn(async (command: string) => {
      executedCommands.push(command);
      for (const [pattern, response] of Object.entries(responses)) {
        if (command.includes(pattern)) {
          return response;
        }
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    }),
    execBinary: vi.fn(async (command: string) => {
      executedCommands.push(command);
      return { stdout: Buffer.from(""), stderr: "", exitCode: 0 };
    }),
    isConnected: vi.fn(() => connected),
    getTarget: vi.fn(() => target),
  } as unknown as SshExecutor;

  return { executor, executedCommands };
}

// --- createSash factory tests ---

describe("createSash", () => {
  it("returns object with bash, executor, connect, disconnect, exec", () => {
    const { executor } = createMockExecutor();
    const sash = createSash({ host: "testhost", executor });

    expect(sash.bash).toBeDefined();
    expect(sash.executor).toBe(executor);
    expect(sash.mounts).toHaveLength(1);
    expect(typeof sash.connect).toBe("function");
    expect(typeof sash.disconnect).toBe("function");
    expect(typeof sash.exec).toBe("function");
  });

  it("connect/disconnect delegates to executor", async () => {
    const { executor } = createMockExecutor();
    const sash = createSash({ host: "testhost", executor });

    await sash.connect();
    expect(executor.connect).toHaveBeenCalled();

    await sash.disconnect();
    expect(executor.disconnect).toHaveBeenCalled();
  });

  it("passes forceful disconnect options through to the executor", async () => {
    const { executor } = createMockExecutor();
    const sash = createSash({ host: "testhost", executor });

    await sash.disconnect({ force: true });
    expect(executor.disconnect).toHaveBeenCalledWith({ force: true });
  });

  it("exec on remote path hits SshFs (which calls executor.exec)", async () => {
    const { executor, executedCommands } = createMockExecutor({
      ls: { stdout: "file1.txt\nfile2.txt\n", stderr: "", exitCode: 0 },
    });
    const sash = createSash({ host: "testhost", executor });
    await sash.connect();

    const result = await sash.exec("ls /remote");
    // The SshFs should have delegated to executor.exec
    expect(executedCommands.length).toBeGreaterThan(0);
  });

  it("exec echo on local path uses InMemoryFs (does not hit SSH)", async () => {
    const { executor, executedCommands } = createMockExecutor();
    const sash = createSash({ host: "testhost", executor });

    const result = await sash.exec("echo hello");
    expect(result.stdout).toContain("hello");
    // echo is a built-in, should not call executor
    expect(executedCommands.length).toBe(0);
  });

  it("ssh-status prints connection info", async () => {
    const { executor } = createMockExecutor();
    const sash = createSash({ host: "testhost", executor });
    await sash.connect();

    const result = await sash.exec("ssh-status");
    expect(result.stdout).toContain("testuser@testhost");
    expect(result.stdout).toContain("Connected: true");
    expect(result.stdout).toContain("Mount: /remote");
  });

  it("cd /remote && pwd shows virtual mount path", async () => {
    const { executor } = createMockExecutor();
    const sash = createSash({ host: "testhost", executor });

    const result = await sash.exec("cd /remote && pwd");
    expect(result.stdout.trim()).toBe("/remote");
  });

  it("uses custom mountPoint and remotePath", async () => {
    const { executor } = createMockExecutor();
    const sash = createSash({
      host: "testhost",
      executor,
      mountPoint: "/srv",
      remotePath: "/var/log",
    });

    const result = await sash.exec("ssh-status");
    expect(result.stdout).toContain("Mount: /srv -> /var/log");
  });

  it("maps mount root to the configured remotePath instead of remote '/'", async () => {
    const { executor, executedCommands } = createMockExecutor(
      "testuser@testhost",
      {
        "/Users/cychi": {
          stdout: "Desktop\nDocuments\n",
          stderr: "",
          exitCode: 0,
        },
      },
    );
    const sash = createSash({
      host: "testhost",
      executor,
      remotePath: "/Users/cychi",
    });

    await sash.exec("ls /remote");
    expect(
      executedCommands.some((command) => command.includes("'/Users/cychi'")),
    ).toBe(true);
  });

  it("warms cache for absolute glob paths before execution", async () => {
    const { executor } = createMockExecutor("testuser@testhost", {
      "ls -1A '/repo'": {
        stdout: "alpha\nbeta\n",
        stderr: "",
        exitCode: 0,
      },
      "stat -L -c '%F|%a|%s|%Y' '/repo/alpha'": {
        stdout: "directory|755|0|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
      "stat -L -c '%F|%a|%s|%Y' '/repo/beta'": {
        stdout: "regular file|644|0|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
    });
    const sash = createSash({
      host: "testhost",
      executor,
      remotePath: "/repo",
    });

    const result = await sash.exec("echo /remote/*");
    expect(result.stdout.trim()).toContain("/remote/alpha");
    expect(result.stdout.trim()).toContain("/remote/beta");
  });

  it("warms cache for relative glob paths after cd", async () => {
    const { executor } = createMockExecutor("testuser@testhost", {
      "stat -L -c '%F|%a|%s|%Y' '/repo/cod'": {
        stdout: "directory|755|0|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
      "ls -1A '/repo/cod'": {
        stdout: "ClawTeam\nopenclaw\n",
        stderr: "",
        exitCode: 0,
      },
      "stat -L -c '%F|%a|%s|%Y' '/repo/cod/ClawTeam'": {
        stdout: "directory|755|0|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
      "stat -L -c '%F|%a|%s|%Y' '/repo/cod/openclaw'": {
        stdout: "directory|755|0|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
    });
    const sash = createSash({
      host: "testhost",
      executor,
      remotePath: "/repo",
    });

    const result = await sash.exec("cd /remote/cod && echo *");
    expect(result.stdout.trim()).toContain("ClawTeam");
    expect(result.stdout.trim()).toContain("openclaw");
  });
});

describe("createMultiSash", () => {
  it("mounts multiple remotes under /remote/<name>", async () => {
    const first = createMockExecutor("static.chicy.top");
    const second = createMockExecutor("ssh.chicy.top");

    const sash = createMultiSash({
      remotes: [
        { host: "static.chicy.top", executor: first.executor },
        { host: "ssh.chicy.top", executor: second.executor },
      ],
    });

    const result = await sash.exec("ls /remote");
    expect(result.stdout).toContain("static");
    expect(result.stdout).toContain("ssh");
  });

  it("routes remote commands to the matching mount executor", async () => {
    const first = createMockExecutor("static.chicy.top", {
      ls: { stdout: "index.html\n", stderr: "", exitCode: 0 },
    });
    const second = createMockExecutor("ssh.chicy.top", {
      ls: { stdout: "deploy.sh\n", stderr: "", exitCode: 0 },
    });

    const sash = createMultiSash({
      remotes: [
        { host: "static.chicy.top", executor: first.executor },
        { host: "ssh.chicy.top", executor: second.executor },
      ],
    });

    const staticResult = await sash.exec("ls /remote/static");
    expect(staticResult.stdout).toContain("index.html");
    expect(first.executedCommands.length).toBeGreaterThan(0);
    expect(second.executedCommands.length).toBe(0);

    const sshResult = await sash.exec("ls /remote/ssh");
    expect(sshResult.stdout).toContain("deploy.sh");
    expect(second.executedCommands.length).toBeGreaterThan(0);
  });

  it("ssh-status lists all mounted remotes", async () => {
    const first = createMockExecutor("static.chicy.top");
    const second = createMockExecutor("ssh.chicy.top");

    const sash = createMultiSash({
      remotes: [
        { host: "static.chicy.top", executor: first.executor },
        { host: "ssh.chicy.top", executor: second.executor },
      ],
    });
    await sash.connect();

    const result = await sash.exec("ssh-status");
    expect(result.stdout).toContain("/remote/static -> static.chicy.top:/");
    expect(result.stdout).toContain("/remote/ssh -> ssh.chicy.top:/");
  });
});

// --- CLI argument parsing tests ---

describe("parseArgs", () => {
  it("parses user@host:/path correctly", () => {
    const result = parseArgs(["node", "sash", "admin@myhost:/var/log"]);
    expect(result.host).toBe("myhost");
    expect(result.user).toBe("admin");
    expect(result.remotePath).toBe("/var/log");
  });

  it("parses bare host with defaults", () => {
    const result = parseArgs(["node", "sash", "myhost"]);
    expect(result.host).toBe("myhost");
    expect(result.user).toBeUndefined();
    expect(result.remotePath).toBeUndefined();
  });

  it("parses user@host without path", () => {
    const result = parseArgs(["node", "sash", "user@myhost"]);
    expect(result.host).toBe("myhost");
    expect(result.user).toBe("user");
    expect(result.remotePath).toBeUndefined();
  });

  it("parses --port flag", () => {
    const result = parseArgs(["node", "sash", "myhost", "--port", "2222"]);
    expect(result.port).toBe(2222);
  });

  it("parses -i identity flag", () => {
    const result = parseArgs([
      "node",
      "sash",
      "myhost",
      "-i",
      "/home/user/.ssh/id_ed25519",
    ]);
    expect(result.identity).toBe("/home/user/.ssh/id_ed25519");
  });

  it("parses --mount flag", () => {
    const result = parseArgs(["node", "sash", "myhost", "--mount", "/mnt/srv"]);
    expect(result.mountPoint).toBe("/mnt/srv");
  });

  it("parses -c command flag", () => {
    const result = parseArgs(["node", "sash", "myhost", "-c", "ls -la"]);
    expect(result.command).toBe("ls -la");
  });

  it("parses bash-compatible -lc shorthand", () => {
    const result = parseArgs(["node", "sash", "-lc", "ls /remote/static"]);
    expect(result.command).toBe("ls /remote/static");
  });

  it("ignores bash login flags", () => {
    const result = parseArgs([
      "node",
      "sash",
      "--noprofile",
      "--norc",
      "-l",
      "--login",
      "-c",
      "pwd",
    ]);
    expect(result.command).toBe("pwd");
  });

  it("parses -s stdin mode", () => {
    const result = parseArgs(["node", "sash", "-s"]);
    expect(result.readFromStdin).toBe(true);
  });

  it("parses -h help flag", () => {
    const result = parseArgs(["node", "sash", "-h"]);
    expect(result.help).toBe(true);
  });

  it("parses --help flag", () => {
    const result = parseArgs(["node", "sash", "--help"]);
    expect(result.help).toBe(true);
  });

  it("parses combined flags", () => {
    const result = parseArgs([
      "node",
      "sash",
      "deploy@prod-server:/opt/app",
      "--port",
      "2222",
      "-i",
      "~/.ssh/deploy_key",
      "--mount",
      "/app",
      "-c",
      "cat config.yml",
    ]);
    expect(result.host).toBe("prod-server");
    expect(result.user).toBe("deploy");
    expect(result.remotePath).toBe("/opt/app");
    expect(result.port).toBe(2222);
    expect(result.identity).toBe("~/.ssh/deploy_key");
    expect(result.mountPoint).toBe("/app");
    expect(result.command).toBe("cat config.yml");
  });

  it("parses repeated --remote flags", () => {
    const result = parseArgs([
      "node",
      "sash",
      "--remote",
      "static.chicy.top",
      "--remote",
      "prod=ssh.chicy.top:/srv/app",
      "-c",
      "pwd",
    ]);
    expect(result.remoteSpecs).toEqual([
      "static.chicy.top",
      "prod=ssh.chicy.top:/srv/app",
    ]);
    expect(result.command).toBe("pwd");
  });

  it("parses --config flag", () => {
    const result = parseArgs(["node", "sash", "--config", ".rsh/config.json"]);
    expect(result.configPath).toBe(".rsh/config.json");
  });
});

describe("remote config helpers", () => {
  it("derives mount name from ssh alias", () => {
    expect(parseRemoteSpec("static.chicy.top")).toEqual({
      name: "static",
      host: "static.chicy.top",
      user: undefined,
      remotePath: "/",
    });
  });

  it("supports explicit name and remote path", () => {
    expect(parseRemoteSpec("prod=ssh.chicy.top:/srv/app")).toEqual({
      name: "prod",
      host: "ssh.chicy.top",
      user: undefined,
      remotePath: "/srv/app",
    });
  });

  it("loads remotes from config file", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-config-"));
    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            static: "static.chicy.top",
            prod: "ssh.chicy.top:/srv/app",
          },
          ima: {},
        }),
      );

      const loaded = loadSashConfig(tempDir);
      expect(loaded?.remotes).toEqual([
        {
          name: "static",
          host: "static.chicy.top",
          user: undefined,
          controlPersistSeconds: undefined,
          remotePath: "/",
        },
        {
          name: "prod",
          host: "ssh.chicy.top",
          user: undefined,
          controlPersistSeconds: undefined,
          remotePath: "/srv/app",
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to legacy .sash config files", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-config-legacy-"));
    try {
      const configDir = path.join(tempDir, ".sash");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.local.json"),
        JSON.stringify({
          remotes: ["static.chicy.top", "prod=ssh.chicy.top:/srv/app"],
        }),
      );

      const loaded = loadSashConfig(tempDir);
      expect(loaded?.remotes.map((remote) => remote.name)).toEqual([
        "static",
        "prod",
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("applies top-level controlPersistSeconds from config to remotes", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-config-persist-"));
    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          controlPersistSeconds: 180,
          ssh: {
            static: "static.chicy.top",
            ssh: { host: "ssh.chicy.top", controlPersistSeconds: 45 },
          },
        }),
      );

      const loaded = loadSashConfig(tempDir);
      expect(loaded?.controlPersistSeconds).toBe(180);
      expect(loaded?.remotes[0]?.controlPersistSeconds).toBe(180);
      expect(loaded?.remotes[1]?.controlPersistSeconds).toBe(45);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("ignores install-time ssh templates when real remotes exist", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-config-template-"));
    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            static: "xxxx",
            prod: "ssh.chicy.top:/srv/app",
          },
          ima: {},
        }),
      );

      const loaded = loadSashConfig(tempDir);
      expect(loaded?.remotes).toEqual([
        {
          name: "prod",
          host: "ssh.chicy.top",
          user: undefined,
          controlPersistSeconds: undefined,
          remotePath: "/srv/app",
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("throws a specific error when config only contains install-time templates", () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "sash-config-template-only-"),
    );
    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            static: "xxxx",
          },
          ima: {
            路径名: {},
          },
        }),
      );

      expect(() => loadSashConfig(tempDir)).toThrow(
        /only contains install-time ssh templates/i,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("createSession", () => {
  it("builds a multi-remote session from config", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-session-"));
    const previousCwd = process.cwd();
    const previousRshConfig = process.env.RSH_CONFIG;
    const previousSashConfig = process.env.SASH_CONFIG;

    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          baseMountPath: "remote",
          ssh: { static: "static.chicy.top", ssh: "ssh.chicy.top" },
        }),
      );
      process.chdir(tempDir);
      delete process.env.RSH_CONFIG;
      delete process.env.SASH_CONFIG;

      const { session } = createSession(parseArgs(["node", "sash"]));
      expect(session.mounts.map((mount) => mount.mountPoint)).toEqual([
        "/remote/static",
        "/remote/ssh",
      ]);
    } finally {
      process.chdir(previousCwd);
      if (previousRshConfig === undefined) {
        delete process.env.RSH_CONFIG;
      } else {
        process.env.RSH_CONFIG = previousRshConfig;
      }
      if (previousSashConfig === undefined) {
        delete process.env.SASH_CONFIG;
      } else {
        process.env.SASH_CONFIG = previousSashConfig;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("builds a multi-remote session from RSH_CONFIG outside the repo cwd", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-session-env-"));
    const previousCwd = process.cwd();
    const previousRshConfig = process.env.RSH_CONFIG;
    const previousSashConfig = process.env.SASH_CONFIG;

    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      const configPath = path.join(configDir, "config.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            static: "static.chicy.top",
            ssh: "ssh.chicy.top:~",
          },
          ima: {},
        }),
      );
      process.env.RSH_CONFIG = configPath;
      process.chdir(tmpdir());

      const { session } = createSession(parseArgs(["node", "sash"]));
      expect(session.mounts.map((mount) => mount.mountPoint)).toEqual([
        "/remote/static",
        "/remote/ssh",
      ]);
      expect(session.mounts[1]?.remotePath).toBe("~");
    } finally {
      process.chdir(previousCwd);
      if (previousRshConfig === undefined) {
        delete process.env.RSH_CONFIG;
      } else {
        process.env.RSH_CONFIG = previousRshConfig;
      }
      if (previousSashConfig === undefined) {
        delete process.env.SASH_CONFIG;
      } else {
        process.env.SASH_CONFIG = previousSashConfig;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
