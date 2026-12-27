import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseWebBuildConfig, webBuildDefines } from "../../build-config.ts";
import { listFiles, read } from "../helpers/files.ts";
import { repoRoot, webRoot } from "../helpers/paths.ts";

describe("web build profile", () => {
  test("home is the default and keeps the bearer paste; cloud offers it only under WHENTURE_ENV=dev", () => {
    expect(parseWebBuildConfig({})).toEqual({ profile: "home", devSignIn: true });
    expect(parseWebBuildConfig({ WHENTURE_PROFILE: "home" }).devSignIn).toBe(true);
    expect(parseWebBuildConfig({ WHENTURE_PROFILE: "cloud" }).devSignIn).toBe(false);
    expect(parseWebBuildConfig({ WHENTURE_PROFILE: "cloud", WHENTURE_ENV: "prod" }).devSignIn).toBe(
      false,
    );
    expect(parseWebBuildConfig({ WHENTURE_PROFILE: "cloud", WHENTURE_ENV: "dev" }).devSignIn).toBe(
      true,
    );
  });

  test("the build reads no sign-in settings: those are the API's", () => {
    const old = { WEB_OIDC_ISSUER: "not a url", WEB_OIDC_CLIENT_ID: "c" };
    expect(parseWebBuildConfig({ WHENTURE_PROFILE: "cloud", ...old })).toEqual(
      parseWebBuildConfig({ WHENTURE_PROFILE: "cloud" }),
    );
    const files = [
      ...listFiles(join(webRoot, "src")),
      join(webRoot, "build-config.ts"),
      join(webRoot, "vite.config.ts"),
      join(repoRoot, "apps/api/Dockerfile"),
    ];
    for (const file of files) expect(read(file), file).not.toMatch(/WEB_OIDC|WHENTURE_OIDC/);
  });

  test("an unknown profile stops the build", () => {
    for (const value of ["staging", "Cloud"]) {
      expect(() => parseWebBuildConfig({ WHENTURE_PROFILE: value })).toThrow("WHENTURE_PROFILE");
    }
  });

  test("the settings reach the bundle as literal constants", () => {
    expect(webBuildDefines({ profile: "cloud", devSignIn: false })).toEqual({
      __WHENTURE_PROFILE__: '"cloud"',
      __WHENTURE_DEV_SIGN_IN__: "false",
    });
  });
});
