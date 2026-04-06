import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface SashRemoteConfig {
  name?: string;
  host: string;
  user?: string;
  port?: number;
  identity?: string;
  controlPersistSeconds?: number;
  remotePath?: string;
  mountPoint?: string;
}

export type SashRemoteInput = SashRemoteConfig | string;
export type SashNamedRemoteInput =
  | string
  | (Omit<SashRemoteConfig, "name"> & { template?: boolean });

export const INSTALL_TEMPLATE_SSH_VALUE = "xxxx";

export interface SashConfigFile {
  baseMountPath?: string;
  cwd?: string;
  controlPersistSeconds?: number;
  remotes?: SashRemoteInput[];
  ssh?: Record<string, SashNamedRemoteInput>;
  ima?: Record<string, unknown>;
}

export interface LoadedSashConfig {
  configPath: string;
  baseMountPath?: string;
  cwd?: string;
  controlPersistSeconds?: number;
  remotes: SashRemoteConfig[];
  ima?: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function splitUserAndHost(hostValue: string): {
  host: string;
  user?: string;
} {
  const atIndex = hostValue.indexOf("@");
  if (atIndex === -1) {
    return { host: hostValue };
  }

  return {
    user: hostValue.slice(0, atIndex),
    host: hostValue.slice(atIndex + 1),
  };
}

function sanitizeRemoteName(value: string): string {
  const normalized = value
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "remote";
}

export function deriveRemoteName(hostValue: string): string {
  const { host } = splitUserAndHost(hostValue);
  const firstSegment = host.split(".")[0] ?? host;
  return sanitizeRemoteName(firstSegment);
}

export function parseRemoteSpec(spec: string): SashRemoteConfig {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Remote spec cannot be empty");
  }

  let remaining = trimmed;
  let explicitName: string | undefined;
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

  if (!host) {
    throw new Error(`Invalid remote spec: ${spec}`);
  }

  return {
    name: explicitName ?? deriveRemoteName(hostPart),
    host,
    user,
    remotePath,
  };
}

export function normalizeRemoteInput(input: SashRemoteInput): SashRemoteConfig {
  if (typeof input === "string") {
    return parseRemoteSpec(input);
  }

  const hostValue = input.user ? `${input.user}@${input.host}` : input.host;
  return {
    ...input,
    name: input.name ?? deriveRemoteName(hostValue),
    remotePath: input.remotePath ?? "/",
  };
}

function normalizeNamedRemoteInput(
  name: string,
  input: SashNamedRemoteInput,
): SashRemoteConfig {
  if (typeof input === "string") {
    return parseRemoteSpec(`${name}=${input}`);
  }

  if (!input.host) {
    throw new Error(`Invalid ssh config for ${name}: expected "host"`);
  }

  return normalizeRemoteInput({
    ...input,
    name,
  });
}

function isTemplateNamedRemoteInput(input: unknown): boolean {
  if (typeof input === "string") {
    return input.trim().toLowerCase() === INSTALL_TEMPLATE_SSH_VALUE;
  }

  return isPlainObject(input) && input.template === true;
}

function normalizeSshConfig(
  ssh: SashConfigFile["ssh"],
  configPath: string,
): {
  remotes: SashRemoteConfig[];
  templateNames: string[];
} {
  if (ssh == null) {
    return { remotes: [], templateNames: [] };
  }
  if (!isPlainObject(ssh)) {
    throw new Error(
      `Invalid sash config: expected "ssh" object in ${configPath}`,
    );
  }

  const remotes: SashRemoteConfig[] = [];
  const templateNames: string[] = [];

  for (const [name, value] of Object.entries(ssh)) {
    if (isTemplateNamedRemoteInput(value)) {
      templateNames.push(name);
      continue;
    }

    remotes.push(normalizeNamedRemoteInput(name, value));
  }

  return { remotes, templateNames };
}

function defaultConfigCandidates(cwd: string): string[] {
  return [
    path.resolve(cwd, ".rsh/config.json"),
    path.resolve(cwd, ".sash/config.local.json"),
    path.resolve(cwd, "sash.config.json"),
    path.resolve(cwd, ".sash/config.json"),
  ];
}

export function findSashConfigPath(cwd = process.cwd()): string | null {
  for (const candidate of defaultConfigCandidates(cwd)) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadSashConfig(
  cwd = process.cwd(),
  explicitPath?: string,
): LoadedSashConfig | null {
  const configPath = explicitPath
    ? path.resolve(cwd, explicitPath)
    : findSashConfigPath(cwd);

  if (!configPath) {
    return null;
  }
  if (!existsSync(configPath)) {
    throw new Error(`Sash config not found: ${configPath}`);
  }

  const raw = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<SashConfigFile>;
  const { remotes: remotesFromSsh, templateNames } = normalizeSshConfig(
    parsed.ssh,
    configPath,
  );
  const remotesFromLegacy = Array.isArray(parsed.remotes)
    ? parsed.remotes.map((remote) => normalizeRemoteInput(remote))
    : [];
  const remotes = [...remotesFromSsh, ...remotesFromLegacy];

  if (remotes.length === 0) {
    if (templateNames.length > 0) {
      throw new Error(
        `Invalid sash config: ${configPath} only contains install-time ssh templates (${templateNames.join(", ")}). Replace \"${INSTALL_TEMPLATE_SSH_VALUE}\" with a real SSH alias or host.`,
      );
    }

    throw new Error(
      `Invalid sash config: expected "ssh" object or legacy "remotes" array in ${configPath}`,
    );
  }

  return {
    configPath,
    baseMountPath: parsed.baseMountPath,
    cwd: parsed.cwd,
    controlPersistSeconds: parsed.controlPersistSeconds,
    ima: isPlainObject(parsed.ima) ? parsed.ima : undefined,
    remotes: remotes.map((remote) => {
      const normalized = normalizeRemoteInput(remote);
      return {
        ...normalized,
        controlPersistSeconds:
          normalized.controlPersistSeconds ?? parsed.controlPersistSeconds,
      };
    }),
  };
}
