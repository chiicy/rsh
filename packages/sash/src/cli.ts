import { createInterface } from "node:readline";
import { createMultiSash, createSash } from "./index.js";
import type { MultiSashOptions, SashOptions, SashSession } from "./index.js";
import { loadSashConfig, parseRemoteSpec } from "./remotes.js";

export interface ParsedArgs {
  host: string;
  user?: string;
  remotePath?: string;
  port?: number;
  identity?: string;
  mountPoint?: string;
  command?: string;
  help?: boolean;
  configPath?: string;
  remoteSpecs: string[];
  readFromStdin?: boolean;
}

const USAGE = `Usage: sash [user@]host[:path] [options]
       sash --remote <spec> [--remote <spec> ...] [options]
       sash [--config <path>] [options]
       sash -lc <command>

Options:
  -c <command>     Execute command and exit
  -lc <command>    Bash-compatible shorthand for login shell + command
  --mount <path>   Local mount point (single) or base mount path (multi)
  --port <port>    SSH port (default: 22)
  -i <key>         Identity file (SSH key)
  --remote <spec>  Multi-remote spec: host, host:/path, name=host, name=host:/path
  --config <path>  Load remotes from config file (defaults to .rsh/config.json, with legacy .sash fallbacks)
  -h, --help       Show help`;

export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2); // skip node + script
  const result: ParsedArgs = { host: "", remoteSpecs: [] };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
      i++;
    } else if ((arg === "-lc" || arg === "-cl") && i + 1 < args.length) {
      result.command = args[++i];
      i++;
    } else if (arg === "-c" && i + 1 < args.length) {
      result.command = args[++i];
      i++;
    } else if (arg === "-s") {
      result.readFromStdin = true;
      i++;
    } else if (
      arg === "-l" ||
      arg === "--login" ||
      arg === "--noprofile" ||
      arg === "--norc"
    ) {
      i++;
    } else if (arg === "--rcfile" && i + 1 < args.length) {
      i += 2;
    } else if (arg === "--mount" && i + 1 < args.length) {
      result.mountPoint = args[++i];
      i++;
    } else if (arg === "--port" && i + 1 < args.length) {
      result.port = parseInt(args[++i], 10);
      i++;
    } else if (arg === "-i" && i + 1 < args.length) {
      result.identity = args[++i];
      i++;
    } else if (arg === "--remote" && i + 1 < args.length) {
      result.remoteSpecs.push(args[++i]);
      i++;
    } else if (arg === "--config" && i + 1 < args.length) {
      result.configPath = args[++i];
      i++;
    } else if (!arg.startsWith("-") && !result.host) {
      // Parse [user@]host[:path]
      let remaining = arg;
      const atIdx = remaining.indexOf("@");
      if (atIdx !== -1) {
        result.user = remaining.slice(0, atIdx);
        remaining = remaining.slice(atIdx + 1);
      }
      const colonIdx = remaining.indexOf(":");
      if (colonIdx !== -1) {
        result.host = remaining.slice(0, colonIdx);
        result.remotePath = remaining.slice(colonIdx + 1);
      } else {
        result.host = remaining;
      }
      i++;
    } else {
      i++;
    }
  }

  return result;
}

async function readStdinScript(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function createSession(parsed: ParsedArgs): {
  session: SashSession;
  summary: string[];
} {
  const configPath =
    parsed.configPath ?? process.env.RSH_CONFIG ?? process.env.SASH_CONFIG;

  if (parsed.host && parsed.remoteSpecs.length > 0) {
    throw new Error("Use either a positional host or --remote flags, not both");
  }
  if (parsed.host && configPath) {
    throw new Error("Use either a positional host or --config, not both");
  }
  if (parsed.remoteSpecs.length > 0 && configPath) {
    throw new Error("Use either --remote flags or --config, not both");
  }

  if (parsed.host) {
    const opts: SashOptions = {
      host: parsed.host,
      user: parsed.user,
      port: parsed.port,
      identity: parsed.identity,
      mountPoint: parsed.mountPoint,
      remotePath: parsed.remotePath,
    };

    const session = createSash(opts);
    return {
      session,
      summary: [
        `sash: connected to ${parsed.user ? `${parsed.user}@` : ""}${parsed.host}`,
        `Remote ${parsed.remotePath ?? "/"} mounted at ${opts.mountPoint ?? "/remote"}`,
      ],
    };
  }

  if (parsed.remoteSpecs.length > 0) {
    const opts: MultiSashOptions = {
      remotes: parsed.remoteSpecs.map((spec) => parseRemoteSpec(spec)),
      baseMountPath: parsed.mountPoint,
      cwd: parsed.mountPoint,
    };
    const session = createMultiSash(opts);
    return {
      session,
      summary: [
        `sash: connected to ${session.mounts.length} remotes`,
        ...session.mounts.map(
          (mount) =>
            `  ${mount.mountPoint} -> ${mount.executor.getTarget()}:${mount.remotePath}`,
        ),
      ],
    };
  }

  const loaded = loadSashConfig(process.cwd(), configPath);
  if (!loaded) {
    throw new Error("No host, --remote, or rsh config found");
  }

  const session = createMultiSash({
    remotes: loaded.remotes,
    baseMountPath: parsed.mountPoint ?? loaded.baseMountPath,
    cwd: loaded.cwd ?? parsed.mountPoint,
  });
  return {
    session,
    summary: [
      `sash: loaded ${loaded.configPath}`,
      ...session.mounts.map(
        (mount) =>
          `  ${mount.mountPoint} -> ${mount.executor.getTarget()}:${mount.remotePath}`,
      ),
    ],
  };
}

async function main() {
  const parsed = parseArgs(process.argv);

  if (parsed.help) {
    process.stdout.write(USAGE + "\n");
    process.exit(0);
  }

  let sash: SashSession;
  let summary: string[];
  try {
    ({ session: sash, summary } = createSession(parsed));
  } catch (err) {
    process.stderr.write(
      `Error: ${err instanceof Error ? err.message : err}\n\n${USAGE}\n`,
    );
    process.exit(1);
  }

  try {
    await sash.connect();
  } catch (err) {
    process.stderr.write(
      `Failed to connect: ${err instanceof Error ? err.message : err}\n`,
    );
    process.exit(1);
  }

  if (parsed.command) {
    // -c mode: exec and exit
    const result = await sash.exec(parsed.command);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    await sash.disconnect();
    process.exit(result.exitCode);
  }

  if (parsed.readFromStdin || !process.stdin.isTTY) {
    const script = await readStdinScript();
    const result = await sash.exec(script);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    await sash.disconnect();
    process.exit(result.exitCode);
  }

  // Interactive REPL mode
  process.stdout.write(summary.join("\n") + "\n\n");

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "sash> ",
  });

  rl.prompt();

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      rl.prompt();
      return;
    }
    if (trimmed === "exit" || trimmed === "quit") {
      rl.close();
      return;
    }

    try {
      const result = await sash.exec(trimmed);
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    } catch (err) {
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : err}\n`,
      );
    }
    rl.prompt();
  });

  rl.on("close", async () => {
    process.stdout.write("\nReleasing SSH sessions...\n");
    await sash.disconnect();
    process.exit(0);
  });
}

// Only run main() when this file is the entry point, not when imported for tests
const isDirectRun = !!process.argv[1] && /cli\.(ts|js)$/.test(process.argv[1]);
if (isDirectRun) {
  main();
}
export { createSession, main };
