import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeInstallConfig as writeImaInstallConfig } from "../../../imash/scripts/postinstall.mjs";
import { writeInstallConfig as writeSashInstallConfig } from "../../scripts/postinstall.mjs";

function readJson(filePath: string) {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

describe("sash postinstall", () => {
  it("writes local config into INIT_CWD/.rsh/config.json", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "sash-postinstall-local-"));

    try {
      const result = writeSashInstallConfig({
        env: { INIT_CWD: tempDir },
        cwd: "/ignored/by-init-cwd",
      });

      expect(result.configPath).toBe(path.join(tempDir, ".rsh", "config.json"));
      expect(existsSync(result.configPath)).toBe(true);
      expect(readJson(result.configPath)).toEqual({
        baseMountPath: "remote",
        ssh: {
          static: "xxxx",
        },
        ima: {},
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("writes global config into ~/.rsh when npm install -g is used", () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "sash-postinstall-home-"));
    const tempProject = mkdtempSync(
      path.join(tmpdir(), "sash-postinstall-project-"),
    );

    try {
      const result = writeSashInstallConfig({
        env: {
          INIT_CWD: tempProject,
          npm_config_global: "true",
        },
        cwd: tempProject,
        homeDir: tempHome,
      });

      expect(result.baseDir).toBe(tempHome);
      expect(result.configDir).toBe(path.join(tempHome, ".rsh"));
      expect(readJson(result.configPath)).toEqual({
        baseMountPath: "remote",
        ssh: {
          static: "xxxx",
        },
        ima: {},
      });
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
      rmSync(tempProject, { recursive: true, force: true });
    }
  });

  it("migrates legacy remotes into ssh without adding the install template", () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "sash-postinstall-legacy-"),
    );

    try {
      const legacyDir = path.join(tempDir, ".sash");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        path.join(legacyDir, "config.local.json"),
        JSON.stringify({
          remotes: ["prod=ssh.chicy.top:/srv/app"],
        }),
      );

      const result = writeSashInstallConfig({
        env: { INIT_CWD: tempDir },
        cwd: tempDir,
      });

      expect(readJson(result.configPath)).toEqual({
        baseMountPath: "remote",
        ssh: {
          prod: "ssh.chicy.top:/srv/app",
        },
        ima: {},
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("imash postinstall", () => {
  it("adds the ima template section without changing ssh entries", () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "imash-postinstall-merge-"),
    );

    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            prod: "ssh.chicy.top:/srv/app",
          },
        }),
      );

      const result = writeImaInstallConfig({
        env: { INIT_CWD: tempDir },
        cwd: tempDir,
      });

      expect(readJson(result.configPath)).toEqual({
        baseMountPath: "remote",
        ssh: {
          prod: "ssh.chicy.top:/srv/app",
        },
        ima: {
          路径名: {},
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves existing ima entries instead of overwriting them", () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "imash-postinstall-existing-"),
    );

    try {
      const configDir = path.join(tempDir, ".rsh");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "config.json"),
        JSON.stringify({
          baseMountPath: "remote",
          ssh: {
            prod: "ssh.chicy.top:/srv/app",
          },
          ima: {
            workspace: {
              root: "/data/ima",
            },
          },
        }),
      );

      const result = writeImaInstallConfig({
        env: { INIT_CWD: tempDir },
        cwd: tempDir,
      });

      expect(readJson(result.configPath)).toEqual({
        baseMountPath: "remote",
        ssh: {
          prod: "ssh.chicy.top:/srv/app",
        },
        ima: {
          workspace: {
            root: "/data/ima",
          },
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
