# sash — Remote Bash over SSH

**Status:** active  
**Created:** 2026-04-06  
**Depth:** Standard

## Problem Frame

AI agents and developers need to operate on remote servers as seamlessly as local ones. Currently, running commands on a remote host requires explicit `ssh user@host 'command'` invocations, breaking the illusion of a unified filesystem. 

**sash** creates a virtual bash environment (built on `just-bash`) where remote directories are mounted locally via SSH. Commands like `cd /remote/.openclaw/skills && ls` transparently execute on the remote host.

## Requirements

1. **SshFs**: An `IFileSystem` implementation that proxies all filesystem operations to a remote host over SSH
2. **Remote mount**: Use `MountableFs` to mount `SshFs` at configurable mount points (e.g., `/remote/`)  
3. **Custom commands**: SSH-aware commands (`ssh-connect`, `ssh-disconnect`, `ssh-status`) via `defineCommand`
4. **Full command support**: All just-bash built-in commands (ls, cat, grep, find, cd, etc.) work transparently over the remote filesystem
5. **Connection pooling**: Reuse SSH connections via `ControlMaster` for performance
6. **Unit tests**: Comprehensive tests using mock SSH execution
7. **Simplicity**: Minimal code, no over-abstraction

## Scope Boundaries

- **In scope**: SshFs implementation, mount integration, connection management, CLI entry point, unit tests
- **Out of scope**: SSH key management UI, multi-host orchestration, file watching/sync, browser support

## Technical Approach

### Architecture

```
┌─────────────────────────────────────┐
│           Bash (just-bash)          │
│  ┌──────────┐    ┌───────────────┐  │
│  │ InMemoryFs│    │   SshFs       │  │
│  │ (local)   │    │ (remote SSH)  │  │
│  └──────────┘    └───────────────┘  │
│       ↑                ↑            │
│       └──── MountableFs ────┘       │
└─────────────────────────────────────┘
          ↓                ↓
     Local memory     SSH ControlMaster
                      → remote host
```

### Key Decisions

1. **SSH execution strategy**: Use Node.js `child_process.execFile` to run `ssh` commands rather than a JS SSH library. This leverages the user's existing SSH config (~/.ssh/config), agent forwarding, and ProxyJump chains. Much simpler and more compatible.

2. **ControlMaster for performance**: Open a persistent SSH connection with `-o ControlMaster=auto -o ControlPath=/tmp/sash-%r@%h:%p`. Subsequent commands multiplex over this socket, avoiding per-command connection overhead.

3. **Path translation**: SshFs stores a `remotePath` base. When just-bash calls `readFile("/remote/foo/bar.txt")`, SshFs strips the mount prefix and translates to `ssh host "cat /actual/remote/path/foo/bar.txt"`.

4. **Binary safety**: Use base64 encoding for `readFileBuffer`/`writeFile` with binary content to safely transport over SSH.

5. **Error mapping**: Map SSH exit codes and stderr to appropriate filesystem errors (ENOENT, EACCES, EISDIR, etc.).

## Implementation Units

### Unit 1: Project Setup
- **Goal**: Initialize TypeScript project with proper config
- **Files**: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`
- **Approach**: TypeScript with ESM, vitest for testing
- **Test scenarios**: N/A (config only)
- **Verification**: `npm run build` succeeds

### Unit 2: SSH Executor
- **Goal**: Low-level SSH command execution with connection pooling
- **Files**: `src/ssh-executor.ts`
- **Test file**: `src/__tests__/ssh-executor.test.ts`
- **Approach**: 
  - `SshExecutor` class wrapping `child_process.execFile('ssh', ...)`
  - Methods: `connect()`, `disconnect()`, `exec(command)`, `isConnected()`
  - ControlMaster lifecycle management
  - Configurable timeout, host, user, port, identity file
- **Test scenarios**:
  - Happy: exec returns stdout/stderr/exitCode
  - Happy: connect creates ControlMaster socket
  - Happy: disconnect tears down socket
  - Edge: exec with special characters in command (shell-escaped)
  - Edge: exec with binary output (base64 encoded)
  - Error: connection refused → meaningful error
  - Error: command timeout → abort and clean error
  - Error: host key verification failure detection

### Unit 3: SshFs (IFileSystem implementation)
- **Goal**: Full `IFileSystem` implementation backed by SSH
- **Files**: `src/ssh-fs.ts`
- **Test file**: `src/__tests__/ssh-fs.test.ts`
- **Approach**:
  - Implement every method of `IFileSystem` by translating to remote commands
  - `readFile` → `ssh host "cat path"`
  - `writeFile` → `ssh host "cat > path" <<< content` (via stdin pipe)
  - `stat` → `ssh host "stat -c '%F %a %s %Y' path"` (Linux) with macOS fallback
  - `readdir` → `ssh host "ls -1 path"`
  - `exists` → `ssh host "test -e path"`
  - `mkdir` → `ssh host "mkdir [-p] path"`
  - `rm` → `ssh host "rm [-rf] path"`
  - `cp` → `ssh host "cp [-r] src dest"`
  - `mv` → `ssh host "mv src dest"`
  - `chmod` → `ssh host "chmod mode path"`
  - `symlink` → `ssh host "ln -s target linkPath"`
  - `readlink` → `ssh host "readlink path"`
  - `lstat` → `ssh host "stat -L ..."` (no-follow variant)
  - `realpath` → `ssh host "realpath path"`
  - `utimes` → `ssh host "touch -m -d date path"`
  - `resolvePath` → local path.resolve (no SSH needed)
  - `getAllPaths` → returns `[]` (too expensive for remote)
  - `readdirWithFileTypes` → `ssh host "ls -1F path"` parsed into DirentEntry[]
- **Patterns to follow**: `just-bash/dist/fs/interface.d.ts` IFileSystem interface exactly
- **Test scenarios**:
  - Happy: readFile returns remote file content
  - Happy: writeFile creates/overwrites remote file
  - Happy: stat returns correct FsStat for file and directory
  - Happy: readdir lists directory entries
  - Happy: mkdir with recursive option
  - Happy: rm with force and recursive
  - Happy: cp file and directory
  - Happy: mv rename
  - Happy: symlink/readlink round-trip
  - Happy: chmod changes mode
  - Edge: readFile on non-existent file → ENOENT
  - Edge: readdir on file → ENOTDIR
  - Edge: stat on symlink follows link
  - Edge: paths with spaces and special characters
  - Edge: binary file read/write via base64
  - Error: permission denied → EACCES
  - Error: SSH connection lost mid-operation

### Unit 4: Sash Main (CLI + API)
- **Goal**: Wire SshFs into just-bash with MountableFs, provide CLI and programmatic API
- **Files**: `src/index.ts`, `src/cli.ts`
- **Test file**: `src/__tests__/sash.test.ts`
- **Approach**:
  - `createSash(options)` factory function returns configured Bash instance
  - Options: `{ host, user?, port?, identity?, mountPoint?, remotePath?, cwd? }`
  - Uses `MountableFs` with `InMemoryFs` as base and `SshFs` mounted at `mountPoint`
  - CLI: `sash user@host:/path` opens interactive-like session (exec loop)
  - Custom commands: `ssh-status` shows connection info
- **Test scenarios**:
  - Happy: createSash returns working Bash instance
  - Happy: exec on mounted path hits SshFs
  - Happy: exec on local path hits InMemoryFs
  - Happy: cd into remote mount, then ls
  - Happy: cross-mount cp (remote → local)
  - Integration: full workflow — connect, cd, ls, cat, grep pipeline

### Unit 5: CLI Entry Point
- **Goal**: Executable CLI for sash
- **Files**: `src/cli.ts`, `bin/sash`
- **Test file**: `src/__tests__/cli.test.ts`
- **Approach**:
  - Parse `sash [user@]host[:path]` syntax
  - Options: `--mount`, `--port`, `--identity`
  - Execute commands from `-c` flag or stdin
- **Test scenarios**:
  - Happy: parse `user@host:/path` correctly
  - Happy: parse `host` with defaults
  - Edge: missing host → helpful error
  - Edge: `--port` and `--identity` flags

## Dependencies & Sequencing

```
Unit 1 (setup) → Unit 2 (ssh-executor) → Unit 3 (ssh-fs) → Unit 4 (sash main) → Unit 5 (cli)
```

All units are sequential — each depends on the prior.

## Test Strategy

- All tests use mocked SSH execution (no real SSH needed)  
- Mock `child_process.execFile` to simulate SSH responses
- Integration tests verify full just-bash + SshFs pipeline with mocks
- `vitest` with coverage reporting
