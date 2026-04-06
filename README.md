# rsh

`rsh` is a monorepo for remote shell runtimes.

## Packages

- `@rsh/sash`: SSH-backed remote bash runtime built on top of `just-bash`
- `@rsh/imash`: placeholder package for future IMA integration

## Workspace Layout

```text
packages/
  sash/
  imash/
bin/
docs/
```

## Local Development

```bash
npm install
npm test
npm run build
```

For local SSH workflows during development, the repo still exposes convenience wrappers at the root:

```bash
./bin/sash -c "ls /remote/ssh"
eval "$(./bin/sash-env)"
```

Package-specific docs live in the package directories:

- [packages/sash/README.md](packages/sash/README.md)
- [packages/imash/README.md](packages/imash/README.md)