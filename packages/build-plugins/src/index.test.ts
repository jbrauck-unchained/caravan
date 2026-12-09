import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";

import { provideNavigator } from "./index";

/**
 * Bundle a module with the plugin and import the output, the same way an
 * app bundler would load one of our packages. Each call must bundle
 * different code: imports are cached by URL (and esbuild drops comments).
 */
async function bundleAndImport(contents: string) {
  const result = await build({
    stdin: { contents, loader: "js" },
    bundle: true,
    format: "esm",
    outfile: "out.mjs",
    write: false,
    plugins: [provideNavigator()],
  });
  const code = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
}

const PROBE = `
export const hasHid = typeof navigator !== "undefined" && "hid" in navigator;
export const userAgent = navigator.userAgent;
`;

describe("provideNavigator", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the environment's real navigator (e.g. navigator.hid)", async () => {
    vi.stubGlobal("navigator", { userAgent: "Chrome", hid: {} });
    const mod = await bundleAndImport(`${PROBE}export const id = "real";`);
    expect(mod.hasHid).toBe(true);
    expect(mod.userAgent).toBe("Chrome");
  });

  it("provides a stand-in when there is no navigator", async () => {
    vi.stubGlobal("navigator", undefined);
    const mod = await bundleAndImport(`${PROBE}export const id = "missing";`);
    expect(mod.hasHid).toBe(false);
    expect(mod.userAgent).toBe("nodejs");
  });
});
