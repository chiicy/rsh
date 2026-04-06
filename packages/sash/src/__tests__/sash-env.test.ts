import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sashEnvPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../bin/sash-env",
);

describe("sash-env", () => {
  it("emits a clean config export when a default config is found", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-env-config-"));

    try {
      const configDir = path.join(tempDir, ".rsh");
      const configPath = path.join(configDir, "config.json");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            static: "static.chicy.top",
          },
        }),
      );
      const resolvedConfigPath = realpathSync(configPath);

      const output = execFileSync(sashEnvPath, {
        cwd: tempDir,
        encoding: "utf8",
        env: {
          HOME: process.env.HOME ?? tempDir,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
        },
      });

      expect(output).toContain(
        `export SASH_CONFIG="\${SASH_CONFIG:-${resolvedConfigPath}}"`,
      );
      expect(output).not.toContain("export RSH_CONFIG=");
      expect(
        output
          .split("\n")
          .filter((line) => line.startsWith("export SASH_CONFIG=")),
      ).toHaveLength(1);

      const evaluatedConfigPath = execFileSync(
        "/bin/zsh",
        [
          "-fc",
          `eval "$(${sashEnvPath})"; printf '%s' "$SASH_CONFIG"`,
        ],
        {
          cwd: tempDir,
          encoding: "utf8",
          env: {
            HOME: process.env.HOME ?? tempDir,
            PATH: process.env.PATH ?? "/usr/bin:/bin",
          },
        },
      );

      expect(evaluatedConfigPath).toBe(resolvedConfigPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
