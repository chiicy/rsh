import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATE_REMOTE_VALUE = "xxxx";
const SECTION_DEFAULTS = Object.freeze({
  static: TEMPLATE_REMOTE_VALUE,
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isGlobalInstall(env = process.env) {
  return (
    env.npm_config_global === "true" || env.npm_config_location === "global"
  );
}

function normalizeSection(value) {
  return isPlainObject(value) ? { ...value } : {};
}

function cloneJsonValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function withSectionDefaults(value, defaults) {
  const next = normalizeSection(value);
  if (Object.keys(next).length > 0) {
    return next;
  }

  for (const [name, entry] of Object.entries(defaults)) {
    next[name] = cloneJsonValue(entry);
  }

  return next;
}

export function resolveConfigRoot({
  env = process.env,
  cwd = process.cwd(),
  homeDir = homedir(),
} = {}) {
  return isGlobalInstall(env) ? homeDir : env.INIT_CWD || cwd;
}

function normalizeVirtualPath(value, fallback = "remote") {
  if (typeof value !== "string") {
    return fallback;
  }

  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  return trimmed || fallback;
}

function splitUserAndHost(hostValue) {
  const atIndex = hostValue.indexOf("@");
  if (atIndex === -1) {
    return { host: hostValue };
  }

  return {
    user: hostValue.slice(0, atIndex),
    host: hostValue.slice(atIndex + 1),
  };
}

function deriveRemoteName(hostValue) {
  const { host } = splitUserAndHost(hostValue);
  const firstSegment = host.split(".")[0] ?? host;
  return (
    firstSegment.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") ||
    "remote"
  );
}

function parseRemoteSpec(spec) {
  const trimmed = String(spec).trim();
  let remaining = trimmed;
  let explicitName;
  const equalsIndex = remaining.indexOf("=");
  if (equalsIndex !== -1) {
    explicitName = remaining.slice(0, equalsIndex).trim();
    remaining = remaining.slice(equalsIndex + 1).trim();
  }

  const colonIndex = remaining.indexOf(":");
  const hostPart =
    colonIndex === -1 ? remaining : remaining.slice(0, colonIndex);
  const remotePath =
    colonIndex === -1 ? "/" : remaining.slice(colonIndex + 1) || "/";
  const { host, user } = splitUserAndHost(hostPart);

  return {
    name: explicitName ?? deriveRemoteName(hostPart),
    host,
    user,
    remotePath,
  };
}

function remoteToSectionEntry(remote) {
  const hostValue = remote.user ? `${remote.user}@${remote.host}` : remote.host;
  const remotePath = remote.remotePath ?? "/";
  const keys = Object.keys(remote);
  const simpleKeys = ["name", "host", "user", "remotePath"];
  const isSimple = keys.every((key) => simpleKeys.includes(key));

  if (isSimple) {
    return remotePath === "/" ? hostValue : `${hostValue}:${remotePath}`;
  }

  const { name: _name, ...rest } = remote;
  return {
    ...rest,
    remotePath,
  };
}

function convertLegacyRemotes(remotes) {
  const ssh = {};

  for (const remote of remotes) {
    if (typeof remote === "string") {
      const parsed = parseRemoteSpec(remote);
      ssh[parsed.name] = remoteToSectionEntry(parsed);
      continue;
    }

    if (isPlainObject(remote) && typeof remote.host === "string") {
      const hostValue = remote.user
        ? `${remote.user}@${remote.host}`
        : remote.host;
      const name =
        typeof remote.name === "string" && remote.name.trim()
          ? remote.name
          : deriveRemoteName(hostValue);
      ssh[name] = remoteToSectionEntry({
        ...remote,
        name,
        remotePath:
          typeof remote.remotePath === "string" ? remote.remotePath : "/",
      });
    }
  }

  return ssh;
}

function findLegacyConfig(baseDir) {
  const candidates = [
    path.join(baseDir, ".sash", "config.local.json"),
    path.join(baseDir, "sash.config.json"),
    path.join(baseDir, ".sash", "config.json"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function loadExistingConfig(baseDir, configPath) {
  if (existsSync(configPath)) {
    return readJson(configPath);
  }

  const legacyPath = findLegacyConfig(baseDir);
  if (legacyPath) {
    return readJson(legacyPath);
  }

  return {};
}

export function normalizeConfig(rawConfig) {
  const next = isPlainObject(rawConfig) ? { ...rawConfig } : {};
  next.baseMountPath = normalizeVirtualPath(next.baseMountPath, "remote");

  if (typeof next.cwd === "string") {
    next.cwd = normalizeVirtualPath(next.cwd, next.baseMountPath);
  }

  const ssh = normalizeSection(next.ssh);
  const migratedSsh = Array.isArray(next.remotes)
    ? convertLegacyRemotes(next.remotes)
    : {};

  for (const [name, value] of Object.entries(migratedSsh)) {
    if (!(name in ssh)) {
      ssh[name] = value;
    }
  }

  delete next.remotes;
  next.ssh = withSectionDefaults(ssh, SECTION_DEFAULTS);
  next.ima = normalizeSection(next.ima);

  return next;
}

export function writeInstallConfig({
  env = process.env,
  cwd = process.cwd(),
  homeDir = homedir(),
} = {}) {
  const baseDir = resolveConfigRoot({ env, cwd, homeDir });
  const configDir = path.join(baseDir, ".rsh");
  const configPath = path.join(configDir, "config.json");
  const nextConfig = normalizeConfig(loadExistingConfig(baseDir, configPath));

  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);

  return {
    baseDir,
    configDir,
    configPath,
    config: nextConfig,
  };
}

export function main() {
  writeInstallConfig();
}

const isDirectRun =
  process.argv[1] != null &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
