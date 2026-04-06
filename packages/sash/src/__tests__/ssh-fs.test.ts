import { describe, it, expect, beforeEach } from "vitest";
import { SshFs, quote } from "../ssh-fs";
import type { FsStat } from "../ssh-fs";

// ── Mock SshExecutor ────────────────────────────────────────────────

interface ExecOptions {
  stdin?: string;
  timeout?: number;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ExecCall {
  command: string;
  options?: ExecOptions;
}

class MockSshExecutor {
  calls: ExecCall[] = [];
  nextResult: ExecResult = { stdout: "", stderr: "", exitCode: 0 };
  results: ExecResult[] = [];

  private popResult(): ExecResult {
    if (this.results.length > 0) return this.results.shift()!;
    return this.nextResult;
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ command, options });
    return this.popResult();
  }

  async execBinary(
    command: string,
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
    this.calls.push({ command });
    const r = this.popResult();
    return {
      stdout: Buffer.from(r.stdout),
      stderr: r.stderr,
      exitCode: r.exitCode,
    };
  }

  lastCall(): ExecCall {
    return this.calls[this.calls.length - 1];
  }
}

// ── Tests ───────────────────────────────────────────────────────────

describe("quote", () => {
  it("wraps a simple string in single quotes", () => {
    expect(quote("hello")).toBe("'hello'");
  });

  it("escapes embedded single quotes", () => {
    expect(quote("it's")).toBe("'it'\\''s'");
  });

  it("handles paths with spaces", () => {
    expect(quote("/my path/foo bar")).toBe("'/my path/foo bar'");
  });
});

describe("SshFs", () => {
  let executor: MockSshExecutor;
  let fs: SshFs;

  beforeEach(() => {
    executor = new MockSshExecutor();
    fs = new SshFs({ executor: executor as any });
  });

  // ── readFile ────────────────────────────────────────────────────

  it("readFile returns file content", async () => {
    executor.nextResult = { stdout: "hello world", stderr: "", exitCode: 0 };
    const content = await fs.readFile("/tmp/foo.txt");
    expect(content).toBe("hello world");
    expect(executor.lastCall().command).toBe("cat '/tmp/foo.txt'");
  });

  it("readFile on missing file throws ENOENT", async () => {
    executor.nextResult = {
      stdout: "",
      stderr: "cat: /tmp/missing: No such file or directory",
      exitCode: 1,
    };
    const err: any = await fs.readFile("/tmp/missing").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("ENOENT");
  });

  // ── readFileBuffer ──────────────────────────────────────────────

  it("readFileBuffer decodes base64 correctly", async () => {
    const original = "binary content here";
    const b64 = Buffer.from(original).toString("base64");
    executor.nextResult = { stdout: b64 + "\n", stderr: "", exitCode: 0 };

    const buf = await fs.readFileBuffer("/tmp/data.bin");
    expect(Buffer.from(buf).toString("utf8")).toBe(original);
    expect(executor.lastCall().command).toBe("base64 '/tmp/data.bin'");
  });

  // ── writeFile ───────────────────────────────────────────────────

  it("writeFile sends content via stdin", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.writeFile("/tmp/out.txt", "data");
    expect(executor.lastCall().command).toBe("cat > '/tmp/out.txt'");
    expect(executor.lastCall().options?.stdin).toBe("data");
  });

  // ── appendFile ──────────────────────────────────────────────────

  it("appendFile sends content via stdin", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.appendFile("/tmp/out.txt", "more");
    expect(executor.lastCall().command).toBe("cat >> '/tmp/out.txt'");
    expect(executor.lastCall().options?.stdin).toBe("more");
  });

  // ── exists ──────────────────────────────────────────────────────

  it("exists returns true when exit code is 0", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    expect(await fs.exists("/tmp/yes")).toBe(true);
    expect(executor.lastCall().command).toBe("test -e '/tmp/yes'");
  });

  it("exists returns false when exit code is non-zero", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 1 };
    expect(await fs.exists("/tmp/no")).toBe(false);
  });

  // ── stat ────────────────────────────────────────────────────────

  it("stat parses Linux stat output into FsStat", async () => {
    executor.nextResult = {
      stdout: "regular file|644|1234|1700000000\n",
      stderr: "",
      exitCode: 0,
    };
    const s: FsStat = await fs.stat("/tmp/file");
    expect(s.isFile).toBe(true);
    expect(s.isDirectory).toBe(false);
    expect(s.isSymbolicLink).toBe(false);
    expect(s.mode).toBe(0o644);
    expect(s.size).toBe(1234);
    expect(s.mtime).toEqual(new Date(1700000000 * 1000));
    // stat with -L follows symlinks
    expect(executor.lastCall().command).toContain("-L");
  });

  it("stat on directory returns isDirectory=true", async () => {
    executor.nextResult = {
      stdout: "directory|755|4096|1700000000\n",
      stderr: "",
      exitCode: 0,
    };
    const s = await fs.stat("/tmp/dir");
    expect(s.isDirectory).toBe(true);
    expect(s.isFile).toBe(false);
  });

  it("stat falls back to BSD stat format", async () => {
    executor.results = [
      {
        stdout: "",
        stderr: "stat: illegal option -- c\nusage: stat ...\n",
        exitCode: 1,
      },
      {
        stdout: "Directory|755|4096|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
    ];

    const s = await fs.stat("/tmp/dir");
    expect(s.isDirectory).toBe(true);
    expect(executor.calls[0]?.command).toContain("stat -L -c");
    expect(executor.calls[1]?.command).toContain("stat -L -f");
  });

  // ── mkdir ───────────────────────────────────────────────────────

  it("mkdir without recursive", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.mkdir("/tmp/newdir");
    expect(executor.lastCall().command).toBe("mkdir '/tmp/newdir'");
  });

  it("mkdir with recursive flag", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.mkdir("/tmp/a/b/c", { recursive: true });
    expect(executor.lastCall().command).toBe("mkdir -p '/tmp/a/b/c'");
  });

  // ── readdir ─────────────────────────────────────────────────────

  it("readdir parses ls output, filters empty lines", async () => {
    executor.nextResult = {
      stdout: "file1\nfile2\n.hidden\n",
      stderr: "",
      exitCode: 0,
    };
    const entries = await fs.readdir("/tmp/dir");
    expect(entries).toEqual(["file1", "file2", ".hidden"]);
    expect(executor.lastCall().command).toBe("ls -1A '/tmp/dir'");
  });

  it("readdir handles empty directory", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    const entries = await fs.readdir("/tmp/empty");
    expect(entries).toEqual([]);
  });

  // ── readdirWithFileTypes ────────────────────────────────────────

  it("readdirWithFileTypes returns DirentEntry[]", async () => {
    executor.results = [
      {
        stdout: "readme.md\nsubdir\nlink.txt\n",
        stderr: "",
        exitCode: 0,
      },
      {
        stdout: "regular file|644|10|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
      {
        stdout: "directory|755|4096|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
      {
        stdout: "symbolic link|777|12|1700000000\n",
        stderr: "",
        exitCode: 0,
      },
    ];
    const entries = await fs.readdirWithFileTypes!("/tmp/dir");
    expect(entries).toEqual([
      {
        name: "readme.md",
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      },
      {
        name: "subdir",
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
      },
      {
        name: "link.txt",
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
      },
    ]);
  });

  // ── rm ──────────────────────────────────────────────────────────

  it("rm with recursive and force flags", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.rm("/tmp/dir", { recursive: true, force: true });
    expect(executor.lastCall().command).toBe("rm -r -f '/tmp/dir'");
  });

  it("rm simple file", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.rm("/tmp/file.txt");
    expect(executor.lastCall().command).toBe("rm '/tmp/file.txt'");
  });

  // ── cp ──────────────────────────────────────────────────────────

  it("cp with recursive flag", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.cp("/tmp/src", "/tmp/dest", { recursive: true });
    expect(executor.lastCall().command).toBe("cp -r '/tmp/src' '/tmp/dest'");
  });

  // ── mv ──────────────────────────────────────────────────────────

  it("mv renames", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.mv("/tmp/old", "/tmp/new");
    expect(executor.lastCall().command).toBe("mv '/tmp/old' '/tmp/new'");
  });

  // ── chmod ───────────────────────────────────────────────────────

  it("chmod formats mode as octal", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.chmod("/tmp/script", 0o755);
    expect(executor.lastCall().command).toBe("chmod 755 '/tmp/script'");
  });

  // ── symlink / readlink ──────────────────────────────────────────

  it("symlink creates a symbolic link", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.symlink("/tmp/target", "/tmp/link");
    expect(executor.lastCall().command).toBe("ln -s '/tmp/target' '/tmp/link'");
  });

  it("readlink returns link target", async () => {
    executor.nextResult = { stdout: "/tmp/target\n", stderr: "", exitCode: 0 };
    const target = await fs.readlink("/tmp/link");
    expect(target).toBe("/tmp/target");
  });

  // ── link ────────────────────────────────────────────────────────

  it("link creates hard link", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.link("/tmp/existing", "/tmp/hardlink");
    expect(executor.lastCall().command).toBe(
      "ln '/tmp/existing' '/tmp/hardlink'",
    );
  });

  // ── lstat ───────────────────────────────────────────────────────

  it("lstat returns symlink info without following", async () => {
    executor.nextResult = {
      stdout: "symbolic link|777|12|1700000000\n",
      stderr: "",
      exitCode: 0,
    };
    const s = await fs.lstat("/tmp/link");
    expect(s.isSymbolicLink).toBe(true);
    expect(s.isFile).toBe(false);
    // lstat should NOT use -L flag
    expect(executor.lastCall().command).not.toContain("-L");
    expect(executor.lastCall().command).toContain("stat -c");
  });

  // ── realpath ────────────────────────────────────────────────────

  it("realpath resolves path", async () => {
    executor.nextResult = {
      stdout: "/home/user/actual\n",
      stderr: "",
      exitCode: 0,
    };
    const resolved = await fs.realpath("/tmp/link");
    expect(resolved).toBe("/home/user/actual");
  });

  // ── utimes ──────────────────────────────────────────────────────

  it("utimes sets mtime", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    const mtime = new Date("2024-01-15T12:00:00.000Z");
    await fs.utimes("/tmp/file", new Date(), mtime);
    expect(executor.lastCall().command).toContain(
      "touch -m -d '2024-01-15T12:00:00.000Z'",
    );
    expect(executor.lastCall().command).toContain("'/tmp/file'");
  });

  // ── resolvePath ─────────────────────────────────────────────────

  it("resolvePath uses posix resolution", () => {
    expect(fs.resolvePath("/home/user", "docs/file.txt")).toBe(
      "/home/user/docs/file.txt",
    );
    expect(fs.resolvePath("/home/user", "../other/file.txt")).toBe(
      "/home/other/file.txt",
    );
    expect(fs.resolvePath("/home/user", "/absolute")).toBe("/absolute");
  });

  // ── getAllPaths ─────────────────────────────────────────────────

  it("getAllPaths exposes the cached virtual root", () => {
    expect(fs.getAllPaths()).toEqual(["/"]);
  });

  // ── Error mapping ───────────────────────────────────────────────

  it("maps 'Permission denied' to EACCES", async () => {
    executor.nextResult = {
      stdout: "",
      stderr: "cat: /root/secret: Permission denied",
      exitCode: 1,
    };
    const err: any = await fs.readFile("/root/secret").catch((e) => e);
    expect(err.code).toBe("EACCES");
  });

  it("maps 'Not a directory' to ENOTDIR", async () => {
    executor.nextResult = {
      stdout: "",
      stderr: "ls: /tmp/file/sub: Not a directory",
      exitCode: 2,
    };
    const err: any = await fs.readdir("/tmp/file/sub").catch((e) => e);
    expect(err.code).toBe("ENOTDIR");
  });

  it("maps 'Is a directory' to EISDIR", async () => {
    executor.nextResult = {
      stdout: "",
      stderr: "cat: /tmp/dir: Is a directory",
      exitCode: 1,
    };
    const err: any = await fs.readFile("/tmp/dir").catch((e) => e);
    expect(err.code).toBe("EISDIR");
  });

  it("maps 'File exists' to EEXIST", async () => {
    executor.nextResult = {
      stdout: "",
      stderr: "mkdir: cannot create directory '/tmp/dir': File exists",
      exitCode: 1,
    };
    const err: any = await fs.mkdir("/tmp/dir").catch((e) => e);
    expect(err.code).toBe("EEXIST");
  });

  // ── basePath ────────────────────────────────────────────────────

  it("basePath is prepended to all paths", async () => {
    const bfs = new SshFs({
      executor: executor as any,
      basePath: "/home/user",
    });
    executor.nextResult = { stdout: "data", stderr: "", exitCode: 0 };
    await bfs.readFile("docs/file.txt");
    expect(executor.lastCall().command).toBe("cat '/home/user/docs/file.txt'");
  });

  it("basePath is used for mount root path '/'", async () => {
    const bfs = new SshFs({
      executor: executor as any,
      basePath: "/Users/cychi",
    });
    executor.nextResult = {
      stdout: "Desktop\nDocuments\n",
      stderr: "",
      exitCode: 0,
    };
    await bfs.readdir("/");
    expect(executor.lastCall().command).toBe("ls -1A '/Users/cychi'");
  });

  it("basePath resolves relative paths correctly", async () => {
    const bfs = new SshFs({
      executor: executor as any,
      basePath: "/home/user",
    });
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await bfs.exists("../other/file");
    expect(executor.lastCall().command).toBe("test -e '/home/other/file'");
  });

  it("supports remote home shorthand basePath '~'", async () => {
    const bfs = new SshFs({
      executor: executor as any,
      basePath: "~",
    });
    executor.results = [
      { stdout: "/Users/cychi\n", stderr: "", exitCode: 0 },
      { stdout: "Desktop\nDocuments\n", stderr: "", exitCode: 0 },
    ];

    const entries = await bfs.readdir("/");
    expect(entries).toEqual(["Desktop", "Documents"]);
    expect(executor.calls[0]?.command).toBe("cd ~ && pwd");
    expect(executor.lastCall().command).toBe("ls -1A '/Users/cychi'");
  });

  // ── Quoting paths with spaces ───────────────────────────────────

  it("paths with spaces are properly quoted", async () => {
    executor.nextResult = { stdout: "content", stderr: "", exitCode: 0 };
    await fs.readFile("/my dir/my file.txt");
    expect(executor.lastCall().command).toBe("cat '/my dir/my file.txt'");
  });

  it("paths with single quotes are escaped", async () => {
    executor.nextResult = { stdout: "", stderr: "", exitCode: 0 };
    await fs.exists("/tmp/it's a file");
    expect(executor.lastCall().command).toBe("test -e '/tmp/it'\\''s a file'");
  });
});
