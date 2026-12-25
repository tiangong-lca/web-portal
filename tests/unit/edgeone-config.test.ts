import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

describe("EdgeOne deployment configuration", () => {
  it("exposes transitive packages to the EdgeOne bundler while enforcing the lockfile", () => {
    const configuration = JSON.parse(
      readFileSync(`${process.cwd()}/edgeone.json`, "utf8"),
    ) as Record<string, unknown>;

    expect(configuration.installCommand).toBe(
      "pnpm --config.public-hoist-pattern='*' install --frozen-lockfile",
    );
    expect(configuration.buildCommand).toBe("pnpm_config_verify_deps_before_run=false pnpm build");
  });

  it("uses the current Cloud Functions duration and region fields", () => {
    const configuration = JSON.parse(
      readFileSync(`${process.cwd()}/edgeone.json`, "utf8"),
    ) as Record<string, unknown>;
    const cloudFunctions = configuration.cloudFunctions as Record<string, unknown>;

    expect(cloudFunctions).toMatchObject({
      maxDuration: 40,
      regions: { overseas: ["na-ashburn"] },
    });
    expect(cloudFunctions).not.toHaveProperty("nodejs");
    expect(cloudFunctions).not.toHaveProperty("overseasRegions");
  });
});
