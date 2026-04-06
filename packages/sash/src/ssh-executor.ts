import { execFile, spawn } from "node:child_process";

export interface SshExecutorOptions {
  host: string;
  user?: string;
  port?: number;
  identity?: string;
  connectTimeout?: number;
  commandTimeout?: number;
  controlPath?: string;
  controlPersistSeconds?: number;
}

export interface SshDisconnectOptions {
  force?: boolean;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExecBinaryResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

export class SshConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshConnectionError";
  }
}

export function escapeForRemoteShell(cmd: string): string {
  // Wrap in single quotes, escaping any embedded single quotes
  // Replace ' with '\'' (end quote, escaped quote, start quote)
  return "'" + cmd.replace(/'/g, "'\\''") + "'";
}

function isMissingControlSocketError(error: unknown): boolean {
  if (!(error instanceof SshConnectionError)) {
    return false;
  }

  return /control socket connect|no such file or directory|mux_client_hello_exchange|connection refused|master.*not running/i.test(
    error.message,
  );
}

export class SshExecutor {
  private readonly host: string;
  private readonly user?: string;
  private readonly port: number;
  private readonly identity?: string;
  private readonly connectTimeout: number;
  private readonly commandTimeout: number;
  private readonly controlPath: string;
  private readonly controlPersistSeconds: number;
  private connected = false;

  constructor(options: SshExecutorOptions) {
    this.host = options.host;
    this.user = options.user;
    this.port = options.port ?? 22;
    this.identity = options.identity;
    this.connectTimeout = options.connectTimeout ?? 10_000;
    this.commandTimeout = options.commandTimeout ?? 30_000;
    this.controlPersistSeconds = options.controlPersistSeconds ?? 600;
    this.controlPath =
      options.controlPath ??
      `${process.env.HOME ?? "/tmp"}/.ssh/sash-ctl-${this.user ? this.user + "@" : ""}${this.host}-${this.port}`;
  }

  getTarget(): string {
    return this.user ? `${this.user}@${this.host}` : this.host;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async connect(): Promise<void> {
    if (await this.hasSharedConnection()) {
      this.connected = true;
      return;
    }

    const args = this.buildBaseArgs();
    args.push(
      ...this.buildSharedConnectionArgs(),
      "-N",
      "-f",
      this.getTarget(),
    );

    try {
      await this.runExecFile(args, this.connectTimeout);
    } catch (error) {
      if (!(await this.hasSharedConnection())) {
        throw error;
      }
    }
    this.connected = true;
  }

  async disconnect(options?: SshDisconnectOptions): Promise<void> {
    if (!options?.force) {
      this.connected = false;
      return;
    }

    const args = [
      ...this.buildBaseArgs(),
      ...this.buildControlSocketArgs(),
      "-O",
      "exit",
      this.getTarget(),
    ];

    try {
      await this.runExecFile(args, this.connectTimeout);
    } catch (error) {
      if (!isMissingControlSocketError(error)) {
        throw error;
      }
    } finally {
      this.connected = false;
    }
  }

  async exec(
    command: string,
    options?: { stdin?: string; timeout?: number },
  ): Promise<ExecResult> {
    const timeout = options?.timeout ?? this.commandTimeout;
    const args = this.buildExecArgs(command);

    if (options?.stdin != null) {
      return this.runWithStdin(args, options.stdin, timeout);
    }

    const { stdout, stderr, exitCode } = await this.runExecFile(args, timeout);
    return { stdout, stderr, exitCode };
  }

  async execBinary(command: string): Promise<ExecBinaryResult> {
    const args = this.buildExecArgs(command);
    return this.runExecFileBinary(args, this.commandTimeout);
  }

  private buildBaseArgs(): string[] {
    const args: string[] = [];
    if (this.port !== 22) {
      args.push("-p", String(this.port));
    }
    if (this.identity) {
      args.push("-i", this.identity);
    }
    args.push("-o", `ConnectTimeout=${Math.ceil(this.connectTimeout / 1000)}`);
    return args;
  }

  private buildControlSocketArgs(): string[] {
    return ["-o", `ControlPath=${this.controlPath}`];
  }

  private buildSharedConnectionArgs(): string[] {
    return [
      "-o",
      "ControlMaster=auto",
      ...this.buildControlSocketArgs(),
      "-o",
      `ControlPersist=${this.controlPersistSeconds}`,
    ];
  }

  private async hasSharedConnection(): Promise<boolean> {
    const args = [
      ...this.buildBaseArgs(),
      ...this.buildControlSocketArgs(),
      "-O",
      "check",
      this.getTarget(),
    ];

    try {
      await this.runExecFile(args, this.connectTimeout);
      return true;
    } catch (error) {
      if (isMissingControlSocketError(error)) {
        return false;
      }
      throw error;
    }
  }

  private buildExecArgs(command: string): string[] {
    const args = this.buildBaseArgs();
    if (this.connected) {
      args.push(...this.buildSharedConnectionArgs());
    }
    args.push(
      this.getTarget(),
      "--",
      "bash",
      "-c",
      escapeForRemoteShell(command),
    );
    return args;
  }

  private runExecFile(
    args: string[],
    timeout: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve, reject) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeout);

      execFile(
        "ssh",
        args,
        { signal: ac.signal, maxBuffer: 50 * 1024 * 1024 },
        (error, stdout, stderr) => {
          clearTimeout(timer);
          if (ac.signal.aborted) {
            reject(new Error("Command timed out"));
            return;
          }
          if (error && "code" in error && error.code === "ABORT_ERR") {
            reject(new Error("Command timed out"));
            return;
          }
          const exitCode =
            error && "code" in error && typeof error.code === "number"
              ? error.code
              : error
                ? 1
                : 0;
          if (exitCode === 255) {
            reject(
              new SshConnectionError(
                `SSH connection failed: ${stderr || error?.message}`,
              ),
            );
            return;
          }
          resolve({
            stdout: stdout as string,
            stderr: stderr as string,
            exitCode,
          });
        },
      );
    });
  }

  private runExecFileBinary(
    args: string[],
    timeout: number,
  ): Promise<ExecBinaryResult> {
    return new Promise((resolve, reject) => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeout);

      execFile(
        "ssh",
        args,
        {
          signal: ac.signal,
          encoding: "buffer" as BufferEncoding,
          maxBuffer: 50 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          clearTimeout(timer);
          if (ac.signal.aborted) {
            reject(new Error("Command timed out"));
            return;
          }
          if (error && "code" in error && error.code === "ABORT_ERR") {
            reject(new Error("Command timed out"));
            return;
          }
          const exitCode =
            error && "code" in error && typeof error.code === "number"
              ? error.code
              : error
                ? 1
                : 0;
          if (exitCode === 255) {
            reject(
              new SshConnectionError(
                `SSH connection failed: ${(stderr as unknown as string) || error?.message}`,
              ),
            );
            return;
          }
          resolve({
            stdout: Buffer.isBuffer(stdout)
              ? stdout
              : Buffer.from(stdout as unknown as string),
            stderr: Buffer.isBuffer(stderr)
              ? stderr.toString()
              : (stderr as unknown as string),
            exitCode,
          });
        },
      );
    });
  }

  private runWithStdin(
    args: string[],
    stdin: string,
    timeout: number,
  ): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const ac = new AbortController();
      const timer = setTimeout(() => {
        ac.abort();
        child.kill();
      }, timeout);

      const child = spawn("ssh", args, { signal: ac.signal });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

      child.on("error", (err) => {
        clearTimeout(timer);
        if (ac.signal.aborted) {
          reject(new Error("Command timed out"));
        } else {
          reject(err);
        }
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (ac.signal.aborted) {
          reject(new Error("Command timed out"));
          return;
        }
        const exitCode = code ?? 1;
        const stdout = Buffer.concat(stdoutChunks).toString();
        const stderr = Buffer.concat(stderrChunks).toString();

        if (exitCode === 255) {
          reject(new SshConnectionError(`SSH connection failed: ${stderr}`));
          return;
        }
        resolve({ stdout, stderr, exitCode });
      });

      child.stdin.write(stdin);
      child.stdin.end();
    });
  }
}
