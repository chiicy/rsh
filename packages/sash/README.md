# @rsh/sash

SSH-backed remote bash runtime for the `rsh` monorepo.

Built on [just-bash](https://github.com/vercel-labs/just-bash), `@rsh/sash` mounts remote directories via SSH so that `cd /remote/var/log && grep error *.log` transparently executes on the remote host.

## Quick Start

```typescript
import { createSash } from "@rsh/sash";

const sash = createSash({
  host: "myserver.com",
  user: "deploy",
  remotePath: "/var/www/app",
});

await sash.connect();
const result = await sash.exec("ls /remote");
console.log(result.stdout);
await sash.disconnect();
```

## CLI

```bash
# Execute a command
sash deploy@myserver.com:/var/www -c "ls -la"

# Bash-compatible form, useful when a tool expects `bash -lc`
sash -lc "ls /remote/static"

# stdin script mode, useful for tools that pipe scripts into a shell
printf 'cd /remote/ssh\nls\n' | sash -s

# Multi-remote mode from explicit aliases
sash --remote static.chicy.top --remote prod=ssh.chicy.top:/srv/app -c "ls /remote"

# Default config mode (great for agents / Copilot)
sash -c "grep -r TODO /remote/static"

# Interactive mode
sash deploy@myserver.com:/var/www
sash> ls /remote
sash> cat /remote/config.json
sash> grep -r "TODO" /remote/src
```

## Multi Remote Config

If you already have passwordless SSH aliases in `~/.ssh/config`, point sash at the aliases directly. The system `ssh` binary resolves `Host`, `User`, `IdentityFile`, `ProxyJump`, and other settings for you.

Running `npm install` or `pnpm install` initializes an `.rsh/config.json` file for you:

- local install writes to the current project root, using `INIT_CWD/.rsh/config.json`
- global install writes to `~/.rsh/config.json`
- if the config already exists, sash only fills in missing sections or install-time templates and preserves your existing entries

Fresh installs seed the config with this split structure:

```json
{
  "baseMountPath": "remote",
  "ssh": {
    "static": "xxxx"
  },
  "ima": {
    "路径名": {}
  }
}
```

`ssh.static = "xxxx"` is an install-time placeholder only. sash ignores it until you replace it with a real SSH alias or host.

Create `.rsh/config.json`:

```json
{
  "baseMountPath": "remote",
  "controlPersistSeconds": 300,
  "ssh": {
    "static": "static.chicy.top",
    "prod": "ssh.chicy.top:/srv/app"
  },
  "ima": {}
}
```

The `ssh` section maps mount names to remote specs. String specs support four forms:

- `host`
- `host:/path`
- `name=host`
- `name=host:/path`

If you prefer a richer per-remote shape, each `ssh` value can also be an object with fields like `host`, `user`, `port`, `identity`, `remotePath`, `mountPoint`, and `controlPersistSeconds`.

By default, the mount name comes from the config key or, for legacy specs, the first label of the SSH alias, so `static.chicy.top` becomes `/remote/static`.

If your config only contains the install-time placeholder, `sash -c ...` will fail fast with a message telling you to replace `xxxx` first.

This is the recommended mode for agents. Once the config exists, a coding agent can simply run:

```bash
sash -c "ls /remote/static"
sash -c "grep -r TODO /remote/ssh"
sash -lc "cd /remote/static && grep -r TODO ."
```

`sash` now accepts common bash launcher forms such as `-lc`, `-cl`, `-l`, `--login`, `--noprofile`, and `--norc`. That makes it practical to point external tooling at `sash` when the tool expects a shell command like `bash -lc '<command>'`.

Static glob patterns on mounted remotes are now cached locally before execution, so common cases like `echo /remote/ssh/cod/*` and `cd /remote/ssh/cod && echo *` expand naturally.

## Natural Shell Integration

If you want bash/zsh-based tools to pick up sash more naturally, prepend this repo's `bin/` directory to `PATH`:

```bash
eval "$(sash-env)"
```

That exposes local `bash` and `zsh` wrapper scripts that forward to `./bin/sash`, so tools that spawn `bash` or `zsh` by `PATH` name can use the mounted remotes without additional configuration.

It also installs lightweight shell wrappers for common read-only filesystem commands. After reloading your shell, commands like `ls /remote/ssh`, `cat /remote/ssh/file.txt`, and `grep -r TODO /remote/static` typed in your current bash/zsh session are automatically routed through sash whenever one of their arguments points at `/remote`.

For arbitrary one-off commands from your current shell, use `sashc`:

```bash
sashc ls /remote/ssh
sashc 'cd /remote/ssh/cod && echo *'
```

Examples:

```bash
bash -lc "ls /remote/ssh"
zsh -lc "grep -r TODO /remote/static"
```

Important limitations:

- tools that invoke an absolute shell path like `/bin/bash` or `/bin/zsh` will bypass these wrappers. For those tools, point their shell setting directly at `./bin/sash`, `./bin/bash`, or `./bin/zsh`.
- this is still not a kernel-level mount, so `cd /remote/ssh` cannot change the parent shell into a virtual directory. Use `sashc 'cd /remote/ssh && ...'` or spawn `bash`/`zsh` through the sash wrappers when you need a remote shell context.

## Why `ssh` And `sash` Showed Different Directories

Interactive `ssh ssh.chicy.top` starts in the remote user's home directory, so plain `ls` shows `~`.

Earlier, `/remote/ssh` was configured to map to the remote filesystem root `/`, so `ls /remote/ssh` showed the root filesystem instead.

The default local config now maps `ssh.chicy.top` to `~`, so `ls /remote/ssh` behaves like an interactive login shell and lists the remote home directory.

## Architecture

```
MountableFs
├── InMemoryFs (local paths)
├── SshFs @ /remote/static
├── SshFs @ /remote/ssh
└── SshExecutor (one per remote, using SSH ControlMaster pooling)
```

- **SshExecutor**: Manages SSH connections with ControlMaster multiplexing
- **SshFs**: Implements just-bash's `IFileSystem` interface via remote shell commands
- **createSash**: Single-remote factory for `/remote`
- **createMultiSash**: Multi-remote factory for `/remote/<name>` mounts

## Glob Behavior

Common literal glob patterns are handled transparently on mounted remotes:

```bash
sash -c "echo /remote/ssh/cod/*"
sash -c "cd /remote/ssh/cod && echo *"
```

The remaining edge case is dynamic glob patterns whose final path only exists after runtime expansion, for example variables or command substitution. `just-bash` currently asks the filesystem for glob candidates synchronously, so sash cannot lazily fetch an unknown remote subtree at that exact point without either preloading much more of the remote tree or changing `just-bash` itself to support async glob discovery.

That means the abstraction gap is now mostly about the shell engine interface, not Linux vs macOS differences on the remote host.

## SSH Reuse

SSH sessions are reused across sash processes, not just inside one in-memory session. Each mounted remote gets a deterministic control socket path, and `SshExecutor.connect()` first checks for an existing master before creating a new one. That means repeated `./bin/sash -c ...` calls, shell wrappers from `sash-env`, and concurrent sash sessions can all reuse the same OpenSSH control socket for the same remote.

By default, sash now releases the local session without sending `ssh -O exit`, so idle shared masters are cleaned up by OpenSSH itself through `ControlPersist=600`. You can tune that timeout with `controlPersistSeconds` in code or config.

If you explicitly want to tear down the shared socket, call `disconnect({ force: true })`.

## API

### `createSash(options)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `host` | string | required | SSH hostname |
| `user` | string | - | SSH username |
| `port` | number | 22 | SSH port |
| `identity` | string | - | Path to SSH key |
| `mountPoint` | string | `/remote` | Local mount path |
| `remotePath` | string | `/` | Remote base path |

### `createMultiSash(options)`

```typescript
const sash = createMultiSash({
  remotes: [
    { host: "static.chicy.top" },
    { host: "ssh.chicy.top", remotePath: "/srv/app", name: "prod" },
  ],
});
```

### Custom Commands

- `ssh-status` — Show connection info for one or many mounts

## Requirements

- Node.js 20+
- `ssh` command available in PATH
- Remote host running Linux with standard coreutils

## Development

```bash
npm install
npm test          # run tests
npm run build     # compile TypeScript
```

## License

MIT
