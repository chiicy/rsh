import path from "node:path";
import { Bash, InMemoryFs, MountableFs, defineCommand, parse } from "just-bash";
import type { BashExecResult } from "just-bash";
import {
  deriveRemoteName,
  type LoadedSashConfig,
  type SashConfigFile,
  type SashRemoteConfig,
  type SashRemoteInput,
} from "./remotes.js";
import { SshExecutor } from "./ssh-executor.js";
import type {
  SshDisconnectOptions,
  SshExecutorOptions,
} from "./ssh-executor.js";
import { SshFs } from "./ssh-fs.js";
import type { SshFsOptions } from "./ssh-fs.js";

export { SshExecutor, SshFs };
export { deriveRemoteName };
export type {
  LoadedSashConfig,
  SashConfigFile,
  SashRemoteConfig,
  SashRemoteInput,
  SshExecutorOptions,
  SshFsOptions,
};

export interface SashMount {
  name: string;
  host: string;
  user?: string;
  remotePath: string;
  mountPoint: string;
  executor: SshExecutor;
}

export interface SashSession {
  bash: Bash;
  mounts: SashMount[];
  connect(): Promise<void>;
  disconnect(options?: SshDisconnectOptions): Promise<void>;
  exec(command: string): Promise<BashExecResult>;
}

export interface SashRemoteOptions extends SashRemoteConfig {
  executor?: SshExecutor;
}

export interface SashOptions {
  host: string;
  user?: string;
  port?: number;
  identity?: string;
  controlPersistSeconds?: number;
  mountPoint?: string;
  remotePath?: string;
  cwd?: string;
  /** Inject a pre-built executor (useful for testing) */
  executor?: SshExecutor;
}

export interface MultiSash extends SashSession {
  executors: SshExecutor[];
}

export interface Sash extends SashSession {
  executor: SshExecutor;
  executors: [SshExecutor];
}

export interface MultiSashOptions {
  remotes: SashRemoteOptions[];
  baseMountPath?: string;
  cwd?: string;
}

interface MountedFilesystem {
  mount: SashMount;
  filesystem: SshFs;
}

function normalizeVirtualMountPath(
  value: string | undefined,
  fallback: string,
): string {
  return path.posix.resolve("/", value ?? fallback);
}

function wordToLiteral(
  word: {
    parts?: Array<{ type: string; value?: string; user?: string | null }>;
  } | null,
): string | null {
  if (!word?.parts) {
    return null;
  }

  let value = "";
  for (const part of word.parts) {
    switch (part.type) {
      case "Literal":
      case "Escaped":
        value += part.value ?? "";
        break;
      case "TildeExpansion":
        value += part.user == null ? "~" : `~${part.user}`;
        break;
      default:
        return null;
    }
  }
  return value;
}

function wordToGlobPattern(word: {
  parts?: Array<{
    type: string;
    value?: string;
    pattern?: string;
    user?: string | null;
  }>;
}): string | null {
  if (!word.parts) {
    return null;
  }

  let value = "";
  let hasGlob = false;
  for (const part of word.parts) {
    switch (part.type) {
      case "Literal":
      case "Escaped":
        value += part.value ?? "";
        break;
      case "Glob":
        value += part.pattern ?? "";
        hasGlob = true;
        break;
      case "TildeExpansion":
        value += part.user == null ? "~" : `~${part.user}`;
        break;
      default:
        return null;
    }
  }

  return hasGlob ? value : null;
}

function extractGlobPatterns(command: string, initialCwd: string): string[] {
  let ast: {
    statements?: Array<{
      pipelines?: Array<{
        commands?: Array<{ type: string; name?: unknown; args?: unknown[] }>;
      }>;
    }>;
  };
  try {
    ast = parse(command);
  } catch {
    return [];
  }

  const patterns: string[] = [];
  let currentCwd = initialCwd;

  for (const statement of ast.statements ?? []) {
    for (const pipeline of statement.pipelines ?? []) {
      for (const commandNode of pipeline.commands ?? []) {
        if (commandNode.type !== "SimpleCommand") {
          continue;
        }

        const simpleCommand = commandNode as {
          name?: {
            parts?: Array<{
              type: string;
              value?: string;
              user?: string | null;
            }>;
          } | null;
          args?: Array<{
            parts?: Array<{
              type: string;
              value?: string;
              pattern?: string;
              user?: string | null;
            }>;
          }>;
        };

        const commandName = wordToLiteral(simpleCommand.name ?? null);
        if (commandName === "cd" && simpleCommand.args?.[0]) {
          const target = wordToLiteral(simpleCommand.args[0]);
          if (target) {
            currentCwd = path.posix.resolve(currentCwd, target);
          }
        }

        for (const arg of simpleCommand.args ?? []) {
          const pattern = wordToGlobPattern(arg);
          if (!pattern) {
            continue;
          }
          patterns.push(path.posix.resolve(currentCwd, pattern));
        }
      }
    }
  }

  return patterns;
}

async function warmMountedGlobCaches(
  mountedFilesystems: MountedFilesystem[],
  command: string,
  cwd: string,
): Promise<void> {
  const patterns = extractGlobPatterns(command, cwd);
  if (patterns.length === 0) {
    return;
  }

  for (const pattern of patterns) {
    for (const mountedFilesystem of mountedFilesystems) {
      const { mount, filesystem } = mountedFilesystem;
      if (
        pattern !== mount.mountPoint &&
        !pattern.startsWith(`${mount.mountPoint}/`)
      ) {
        continue;
      }

      const relativePattern =
        pattern === mount.mountPoint
          ? "/"
          : `/${path.posix.relative(mount.mountPoint, pattern)}`;

      await filesystem.warmGlob(relativePattern);
    }
  }
}

function createExecutor(options: SashRemoteOptions): SshExecutor {
  return (
    options.executor ??
    new SshExecutor({
      host: options.host,
      user: options.user,
      port: options.port,
      identity: options.identity,
      controlPersistSeconds: options.controlPersistSeconds,
    })
  );
}

function ensureUniqueMounts(mounts: SashMount[]): void {
  const names = new Set<string>();
  const mountPoints = new Set<string>();

  for (const mount of mounts) {
    if (names.has(mount.name)) {
      throw new Error(`Duplicate remote name: ${mount.name}`);
    }
    if (mountPoints.has(mount.mountPoint)) {
      throw new Error(`Duplicate mount point: ${mount.mountPoint}`);
    }
    names.add(mount.name);
    mountPoints.add(mount.mountPoint);
  }
}

function createStatusLines(mounts: SashMount[]): string[] {
  if (mounts.length === 1) {
    const mount = mounts[0];
    return [
      `Host: ${mount.executor.getTarget()}`,
      `Connected: ${mount.executor.isConnected()}`,
      `Mount: ${mount.mountPoint} -> ${mount.remotePath}`,
      "",
    ];
  }

  return [
    "Mounted remotes:",
    ...mounts.map(
      (mount) =>
        `- ${mount.name}: ${mount.mountPoint} -> ${mount.executor.getTarget()}:${mount.remotePath} (${mount.executor.isConnected() ? "connected" : "disconnected"})`,
    ),
    "",
  ];
}

function createMountedSash(mounts: SashMount[], cwd: string): MultiSash {
  ensureUniqueMounts(mounts);

  const baseFs = new InMemoryFs();
  for (const mount of mounts) {
    baseFs.mkdirSync(path.posix.dirname(mount.mountPoint), { recursive: true });
  }

  const fs = new MountableFs({ base: baseFs });
  const mountedFilesystems: MountedFilesystem[] = [];
  for (const mount of mounts) {
    const filesystem = new SshFs({
      executor: mount.executor,
      basePath: mount.remotePath,
    });
    mountedFilesystems.push({ mount, filesystem });
    fs.mount(mount.mountPoint, filesystem);
  }

  const sshStatusCommand = defineCommand("ssh-status", async (_args, _ctx) => {
    const lines = createStatusLines(mounts);
    return { stdout: lines.join("\n"), stderr: "", exitCode: 0 };
  });

  const bash = new Bash({
    fs,
    cwd,
    customCommands: [sshStatusCommand],
  });

  return {
    bash,
    mounts,
    executors: mounts.map((mount) => mount.executor),
    async connect() {
      await Promise.all(mounts.map((mount) => mount.executor.connect()));
    },
    async disconnect(options?: SshDisconnectOptions) {
      await Promise.all(
        mounts.map((mount) => mount.executor.disconnect(options)),
      );
    },
    async exec(command: string) {
      await warmMountedGlobCaches(mountedFilesystems, command, cwd);
      return bash.exec(command);
    },
  };
}

export function createMultiSash(options: MultiSashOptions): MultiSash {
  if (options.remotes.length === 0) {
    throw new Error("createMultiSash requires at least one remote");
  }

  const baseMountPath = normalizeVirtualMountPath(
    options.baseMountPath,
    "remote",
  );
  const mounts = options.remotes.map((remote) => {
    const hostValue = remote.user
      ? `${remote.user}@${remote.host}`
      : remote.host;
    const name = remote.name ?? deriveRemoteName(hostValue);
    return {
      name,
      host: remote.host,
      user: remote.user,
      remotePath: remote.remotePath ?? "/",
      mountPoint: normalizeVirtualMountPath(
        remote.mountPoint,
        path.posix.join(baseMountPath, name),
      ),
      executor: createExecutor(remote),
    } satisfies SashMount;
  });

  return createMountedSash(
    mounts,
    normalizeVirtualMountPath(options.cwd, baseMountPath),
  );
}

export function createSash(options: SashOptions): Sash {
  const mountPoint = normalizeVirtualMountPath(options.mountPoint, "remote");
  const remotePath = options.remotePath ?? "/";
  const hostValue = options.user
    ? `${options.user}@${options.host}`
    : options.host;
  const mount: SashMount = {
    name: deriveRemoteName(hostValue),
    host: options.host,
    user: options.user,
    remotePath,
    mountPoint,
    executor: createExecutor(options),
  };
  const session = createMountedSash(
    [mount],
    normalizeVirtualMountPath(options.cwd, mountPoint),
  );

  return {
    ...session,
    executor: mount.executor,
    executors: [mount.executor],
  };
}
