import path from "node:path";
import type { SshExecutor } from "./ssh-executor.js";

// ── Types matching just-bash IFileSystem ────────────────────────────

export type BufferEncoding =
  | "utf8"
  | "utf-8"
  | "ascii"
  | "binary"
  | "base64"
  | "hex"
  | "latin1";

export type FileContent = string | Uint8Array;

export interface ReadFileOptions {
  encoding?: BufferEncoding | null;
}

export interface WriteFileOptions {
  encoding?: BufferEncoding;
}

export interface DirentEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface FsStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  mode: number;
  size: number;
  mtime: Date;
}

export interface MkdirOptions {
  recursive?: boolean;
}

export interface RmOptions {
  recursive?: boolean;
  force?: boolean;
}

export interface CpOptions {
  recursive?: boolean;
}

export interface IFileSystem {
  readFile(
    path: string,
    options?: ReadFileOptions | BufferEncoding,
  ): Promise<string>;
  readFileBuffer(path: string): Promise<Uint8Array>;
  writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void>;
  appendFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<FsStat>;
  mkdir(path: string, options?: MkdirOptions): Promise<void>;
  readdir(path: string): Promise<string[]>;
  readdirWithFileTypes?(path: string): Promise<DirentEntry[]>;
  rm(path: string, options?: RmOptions): Promise<void>;
  cp(src: string, dest: string, options?: CpOptions): Promise<void>;
  mv(src: string, dest: string): Promise<void>;
  resolvePath(base: string, path: string): string;
  getAllPaths(): string[];
  chmod(path: string, mode: number): Promise<void>;
  symlink(target: string, linkPath: string): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  readlink(path: string): Promise<string>;
  lstat(path: string): Promise<FsStat>;
  realpath(path: string): Promise<string>;
  utimes(path: string, atime: Date, mtime: Date): Promise<void>;
}

// ── Helpers ─────────────────────────────────────────────────────────

export function quote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function isPortableCommandCompatError(stderr: string): boolean {
  return /illegal option|unknown option|invalid option|unrecognized option|usage: stat/i.test(
    stderr,
  );
}

function mapError(result: ExecResult, fallbackMsg: string): Error {
  const stderr = result.stderr;
  let code = "EIO";

  if (/no such file or directory/i.test(stderr)) {
    code = "ENOENT";
  }
  if (/permission denied/i.test(stderr)) {
    code = "EACCES";
  }
  if (/not a directory/i.test(stderr)) {
    code = "ENOTDIR";
  }
  if (/is a directory/i.test(stderr)) {
    code = "EISDIR";
  }
  if (/file exists/i.test(stderr)) {
    code = "EEXIST";
  }

  const msg = stderr.trim() || fallbackMsg;
  return Object.assign(new Error(msg), { code });
}

function parseStat(output: string): FsStat {
  const trimmed = output.trim();
  const delimited = trimmed.split("|");
  if (delimited.length === 4) {
    const [typeStr, modeOctal, sizeStr, mtimeStr] = delimited;
    return parseStatFields(typeStr, modeOctal, sizeStr, mtimeStr);
  }

  // Legacy GNU space-delimited format.
  const match = trimmed.match(/^(.+?)\s+([0-7]+)\s+(\d+)\s+(\d+)$/);
  if (!match) {
    throw new Error(`Failed to parse stat output: ${trimmed}`);
  }

  const [, typeStr, modeOctal, sizeStr, mtimeStr] = match;
  return parseStatFields(typeStr, modeOctal, sizeStr, mtimeStr);
}

function parseStatFields(
  typeStr: string,
  modeOctal: string,
  sizeStr: string,
  mtimeStr: string,
): FsStat {
  const typeLower = typeStr.toLowerCase();

  return {
    isFile: typeLower === "regular file" || typeLower === "regular empty file",
    isDirectory: typeLower === "directory",
    isSymbolicLink: typeLower === "symbolic link",
    mode: parseInt(modeOctal, 8),
    size: parseInt(sizeStr, 10),
    mtime: new Date(parseInt(mtimeStr, 10) * 1000),
  };
}

// ── SshFs ───────────────────────────────────────────────────────────

export interface SshFsOptions {
  executor: SshExecutor;
  basePath?: string;
}

export class SshFs implements IFileSystem {
  private readonly executor: SshExecutor;
  private readonly basePath: string;
  private resolvedBasePath?: string;
  private resolvingBasePath?: Promise<string>;
  private readonly cachedPaths = new Set<string>(["/"]);
  private readonly hydratedDepths = new Map<string, number>();

  constructor(options: SshFsOptions) {
    this.executor = options.executor;
    this.basePath = options.basePath ?? "/";
  }

  private async resolveBasePath(): Promise<string> {
    if (!this.basePath.startsWith("~")) {
      return this.basePath;
    }

    if (this.resolvedBasePath) {
      return this.resolvedBasePath;
    }

    if (!this.resolvingBasePath) {
      this.resolvingBasePath = (async () => {
        const home = (await this.runChecked("cd ~ && pwd")).trim();
        if (!home.startsWith("/")) {
          throw new Error(`Failed to resolve remote home path: ${home}`);
        }

        if (this.basePath === "~") {
          return home;
        }

        return path.posix.resolve(home, this.basePath.slice(2));
      })();
    }

    this.resolvedBasePath = await this.resolvingBasePath;
    return this.resolvedBasePath;
  }

  private async full(p: string): Promise<string> {
    const basePath = await this.resolveBasePath();
    const mountRelativePath = p === "/" ? "" : p.replace(/^\/+/, "");
    return mountRelativePath
      ? path.posix.resolve(basePath, mountRelativePath)
      : basePath;
  }

  private normalizeVirtualPath(p: string): string {
    return path.posix.resolve("/", p);
  }

  private rememberPath(p: string): void {
    const normalized = this.normalizeVirtualPath(p);
    this.cachedPaths.add("/");

    if (normalized === "/") {
      return;
    }

    let current = "";
    for (const segment of normalized.split("/").filter(Boolean)) {
      current += `/${segment}`;
      this.cachedPaths.add(current);
    }
  }

  private forgetSubtree(p: string): void {
    const normalized = this.normalizeVirtualPath(p);

    if (normalized === "/") {
      this.cachedPaths.clear();
      this.cachedPaths.add("/");
      this.hydratedDepths.clear();
      return;
    }

    for (const cachedPath of [...this.cachedPaths]) {
      if (
        cachedPath === normalized ||
        cachedPath.startsWith(`${normalized}/`)
      ) {
        this.cachedPaths.delete(cachedPath);
      }
    }

    for (const cachedDir of [...this.hydratedDepths.keys()]) {
      if (cachedDir === normalized || cachedDir.startsWith(`${normalized}/`)) {
        this.hydratedDepths.delete(cachedDir);
      }
    }
  }

  private getHydratedDepth(p: string): number {
    return this.hydratedDepths.get(this.normalizeVirtualPath(p)) ?? 0;
  }

  private markHydratedDepth(p: string, depth: number): void {
    const normalized = this.normalizeVirtualPath(p);
    const previousDepth = this.getHydratedDepth(normalized);
    this.hydratedDepths.set(normalized, Math.max(previousDepth, depth));
  }

  private globInfo(pattern: string): {
    root: string;
    depth: number;
  } | null {
    const normalizedPattern = this.normalizeVirtualPath(pattern);
    const segments = normalizedPattern.split("/").filter(Boolean);
    const firstGlobIndex = segments.findIndex((segment) =>
      /[*?[]/.test(segment),
    );

    if (firstGlobIndex === -1) {
      return null;
    }

    const rootSegments = segments.slice(0, firstGlobIndex);
    const remainingSegments = segments.length - firstGlobIndex;
    const recursive = segments
      .slice(firstGlobIndex)
      .some((segment) => segment.includes("**"));

    return {
      root: rootSegments.length === 0 ? "/" : `/${rootSegments.join("/")}`,
      depth: recursive
        ? Number.POSITIVE_INFINITY
        : Math.max(1, remainingSegments),
    };
  }

  private async warmSubtree(dir: string, depth: number): Promise<void> {
    const normalizedDir = this.normalizeVirtualPath(dir);
    const currentDepth = this.getHydratedDepth(normalizedDir);

    if (currentDepth === Number.POSITIVE_INFINITY) {
      return;
    }
    if (depth !== Number.POSITIVE_INFINITY && currentDepth >= depth) {
      return;
    }

    let entries: DirentEntry[];
    try {
      entries = await this.readdirWithFileTypes(normalizedDir);
    } catch {
      return;
    }

    this.rememberPath(normalizedDir);
    this.markHydratedDepth(normalizedDir, depth);

    for (const entry of entries) {
      const childPath = path.posix.join(normalizedDir, entry.name);
      this.rememberPath(childPath);

      if (!entry.isDirectory) {
        continue;
      }

      if (depth === Number.POSITIVE_INFINITY) {
        await this.warmSubtree(childPath, Number.POSITIVE_INFINITY);
      } else if (depth > 1) {
        await this.warmSubtree(childPath, depth - 1);
      }
    }
  }

  async warmGlob(pattern: string): Promise<void> {
    const info = this.globInfo(pattern);
    if (!info) {
      return;
    }

    await this.warmSubtree(info.root, info.depth);
  }

  private async run(
    command: string,
    opts?: { stdin?: string; timeout?: number },
  ): Promise<ExecResult> {
    return this.executor.exec(command, opts);
  }

  private async runChecked(
    command: string,
    opts?: { stdin?: string; timeout?: number },
  ): Promise<string> {
    const result = await this.run(command, opts);
    if (result.exitCode !== 0) {
      throw mapError(result, `Command failed: ${command}`);
    }
    return result.stdout;
  }

  private async runCheckedWithFallback(
    commands: string[],
    fallbackMsg: string,
  ): Promise<string> {
    let lastResult: ExecResult | undefined;

    for (const command of commands) {
      const result = await this.run(command);
      if (result.exitCode === 0) {
        return result.stdout;
      }

      lastResult = result;
      if (!isPortableCommandCompatError(result.stderr)) {
        break;
      }
    }

    throw mapError(
      lastResult ?? { stdout: "", stderr: fallbackMsg, exitCode: 1 },
      fallbackMsg,
    );
  }

  private async statOutput(p: string, followSymlink: boolean): Promise<string> {
    const fullPath = await this.full(p);
    const followFlag = followSymlink ? "-L " : "";

    return this.runCheckedWithFallback(
      [
        `stat ${followFlag}-c '%F|%a|%s|%Y' ${quote(fullPath)}`,
        `stat ${followFlag}-f '%HT|%Lp|%z|%m' ${quote(fullPath)}`,
      ],
      `stat failed: ${p}`,
    );
  }

  // ── IFileSystem implementation ──────────────────────────────────

  async readFile(
    p: string,
    _options?: ReadFileOptions | BufferEncoding,
  ): Promise<string> {
    return this.runChecked(`cat ${quote(await this.full(p))}`);
  }

  async readFileBuffer(p: string): Promise<Uint8Array> {
    const b64 = await this.runChecked(`base64 ${quote(await this.full(p))}`);
    const buf = Buffer.from(b64.trim(), "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async writeFile(
    p: string,
    content: FileContent,
    _options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    this.rememberPath(p);
    const fullPath = await this.full(p);
    if (content instanceof Uint8Array) {
      const b64 = Buffer.from(content).toString("base64");
      const result = await this.run(`base64 -d > ${quote(fullPath)}`, {
        stdin: b64,
      });
      if (result.exitCode !== 0) {
        throw mapError(result, `writeFile failed: ${p}`);
      }
    } else {
      const result = await this.run(`cat > ${quote(fullPath)}`, {
        stdin: content,
      });
      if (result.exitCode !== 0) {
        throw mapError(result, `writeFile failed: ${p}`);
      }
    }
  }

  async appendFile(
    p: string,
    content: FileContent,
    _options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    this.rememberPath(p);
    const fullPath = await this.full(p);
    if (content instanceof Uint8Array) {
      const b64 = Buffer.from(content).toString("base64");
      const result = await this.run(`base64 -d >> ${quote(fullPath)}`, {
        stdin: b64,
      });
      if (result.exitCode !== 0) {
        throw mapError(result, `appendFile failed: ${p}`);
      }
    } else {
      const result = await this.run(`cat >> ${quote(fullPath)}`, {
        stdin: content,
      });
      if (result.exitCode !== 0) {
        throw mapError(result, `appendFile failed: ${p}`);
      }
    }
  }

  async exists(p: string): Promise<boolean> {
    const result = await this.run(`test -e ${quote(await this.full(p))}`);
    return result.exitCode === 0;
  }

  async stat(p: string): Promise<FsStat> {
    const out = await this.statOutput(p, true);
    return parseStat(out);
  }

  async mkdir(p: string, options?: MkdirOptions): Promise<void> {
    const flags = options?.recursive ? " -p" : "";
    await this.runChecked(`mkdir${flags} ${quote(await this.full(p))}`);
    this.rememberPath(p);
  }

  async readdir(p: string): Promise<string[]> {
    const out = await this.runChecked(`ls -1A ${quote(await this.full(p))}`);
    return out.split("\n").filter((l) => l.length > 0);
  }

  async readdirWithFileTypes(p: string): Promise<DirentEntry[]> {
    const entries = await this.readdir(p);
    return Promise.all(
      entries.map(async (entry) => {
        const stat = await this.lstat(path.posix.join(p, entry));
        return {
          name: entry,
          isFile: stat.isFile,
          isDirectory: stat.isDirectory,
          isSymbolicLink: stat.isSymbolicLink,
        };
      }),
    );
  }

  async rm(p: string, options?: RmOptions): Promise<void> {
    let flags = "";
    if (options?.recursive) flags += " -r";
    if (options?.force) flags += " -f";
    await this.runChecked(`rm${flags} ${quote(await this.full(p))}`);
    this.forgetSubtree(p);
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const flags = options?.recursive ? " -r" : "";
    const fullSrc = await this.full(src);
    const fullDest = await this.full(dest);
    await this.runChecked(`cp${flags} ${quote(fullSrc)} ${quote(fullDest)}`);
    this.rememberPath(dest);
    if (options?.recursive) {
      this.hydratedDepths.delete(this.normalizeVirtualPath(dest));
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    const fullSrc = await this.full(src);
    const fullDest = await this.full(dest);
    await this.runChecked(`mv ${quote(fullSrc)} ${quote(fullDest)}`);
    this.forgetSubtree(src);
    this.rememberPath(dest);
    this.hydratedDepths.delete(this.normalizeVirtualPath(dest));
  }

  resolvePath(base: string, p: string): string {
    return path.posix.resolve(base, p);
  }

  getAllPaths(): string[] {
    return Array.from(this.cachedPaths).sort();
  }

  async chmod(p: string, mode: number): Promise<void> {
    await this.runChecked(
      `chmod ${mode.toString(8)} ${quote(await this.full(p))}`,
    );
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    await this.runChecked(
      `ln -s ${quote(target)} ${quote(await this.full(linkPath))}`,
    );
    this.rememberPath(linkPath);
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    const fullExistingPath = await this.full(existingPath);
    const fullNewPath = await this.full(newPath);
    await this.runChecked(
      `ln ${quote(fullExistingPath)} ${quote(fullNewPath)}`,
    );
    this.rememberPath(newPath);
  }

  async readlink(p: string): Promise<string> {
    const out = await this.runChecked(`readlink ${quote(await this.full(p))}`);
    return out.trim();
  }

  async lstat(p: string): Promise<FsStat> {
    const out = await this.statOutput(p, false);
    return parseStat(out);
  }

  async realpath(p: string): Promise<string> {
    const out = await this.runChecked(`realpath ${quote(await this.full(p))}`);
    return out.trim();
  }

  async utimes(p: string, _atime: Date, mtime: Date): Promise<void> {
    await this.runChecked(
      `touch -m -d ${quote(mtime.toISOString())} ${quote(await this.full(p))}`,
    );
  }
}
