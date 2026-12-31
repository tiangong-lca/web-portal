// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { discoverE2eSpecs, partitionE2eSpecs } from "../../scripts/ci-e2e-shard.mjs";

import {
  buildIdentity,
  packProductionBuild,
  restoreProductionBuild,
} from "../../scripts/ci-production-build.mjs";

const read = (path: string) => readFileSync(path, "utf8");
const setupNode = "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0";
const artifact = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2";

describe("reviewed Actions inputs", () => {
  it("only routes trusted same-repo runs to the isolated pool with Fail-Closed fallback and shards Storybook once", () => {
    const workflow = read(".github/workflows/ci.yml");
    const policy = workflow.split("main_runner: >-")[1]?.split("    steps:")[0];
    const normalized = policy?.trim().replace(/\s+/g, " ") ?? "";
    expect(normalized).toContain("github.repository == 'tiangong-lca/web-portal'");
    expect(normalized).toContain("github.repository_id == '1346265998'");
    expect(normalized).toContain("github.actor != 'dependabot[bot]'");
    expect(normalized).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(normalized).toContain("github.event.pull_request.user.login != 'dependabot[bot]'");
    expect(normalized).toContain(
      "contains(format(',{0},', vars.CI_LOCAL_PLATFORMS), ',linux-x64,')",
    );
    expect(normalized).toContain(
      'format(\'["self-hosted","tg-portal-main","tg-run-{0}-{1}"]\', github.run_id, github.run_attempt)',
    );
    expect(normalized).toContain("|| '\"ubuntu-latest\"'");
    const jobs = [...workflow.matchAll(/^  ([\w-]+):\n((?:    .*\n|\n)*)/gm)];
    const routed = jobs.filter(([, , body]) => body?.includes("needs.plan.outputs.main_runner"));
    expect(routed.map(([, job]) => job)).toEqual([
      "static",
      "browser-build",
      "browser-core",
      "browser-secondary",
      "atlas-parity",
      "components-shard",
    ]);
    expect(workflow).toContain("run: pnpm test:storybook --shard=${{ matrix.shard }}");
    expect(workflow).not.toContain("test:storybook -- --shard");
  });

  it("installs SHA256-verified prebuilt docpact without compiling Rust", () => {
    const docLint = read(".github/workflows/ai-doc-lint.yml");
    expect(docLint).toContain("docpact-v0.1.9/docpact-0.1.9-linux-x64.tar.gz");
    expect(docLint).toContain("7ec345b88ab6aa7b2954c664770a602ba4697c3ab6b2b9483eb4496f7f7f7465");
    expect(docLint).not.toContain("cargo install docpact");
    expect(docLint).not.toContain("dtolnay/rust-toolchain");
  });

  it("uses the baked browser and binds cache reads to the producer receipt", () => {
    const workflow = read(".github/workflows/ci.yml");
    expect(
      workflow.split("if: runner.environment != 'self-hosted'\n        id: playwright-"),
    ).toHaveLength(5);
    expect(workflow.split('chromium.launch({ channel: "chromium" })')).toHaveLength(5);
    expect(workflow).not.toContain("pnpm exec playwright install chromium");
    expect(workflow).toContain("local-receipt: ${{ steps.publish.outputs.receipt }}");
    expect(workflow).toContain("name: Upload exact production build\n        id: upload");
    expect(workflow.split("if: needs.browser-build.outputs.local-receipt != ''")).toHaveLength(3);
    expect(workflow.split("if: steps.local_cache.outputs.hit != 'true'")).toHaveLength(3);
    expect(
      workflow.split("BUILD_RECEIPT: ${{ needs.browser-build.outputs.local-receipt }}"),
    ).toHaveLength(3);
  });

  it.each([
    [".github/workflows/ci.yml", 6, 1],
    [".github/workflows/webgl.yml", 1, 0],
  ] as const)("preserves exact Node and pnpm setup in %s", (path, count, auditCount) => {
    const workflow = read(path);
    const setupSteps = [
      ...workflow.matchAll(/      - name: Set up Node\n([\s\S]*?)(?=\n      - name:)/g),
    ].map(([, step]) => step?.trim());
    const fullSetup =
      path === ".github/workflows/ci.yml"
        ? `uses: ${setupNode}\n        with:\n          node-version-file: .node-version\n          package-manager-cache: \${{ runner.environment == 'github-hosted' }}`
        : `uses: ${setupNode}\n        with:\n          node-version-file: .node-version`;
    const auditSetup = `uses: ${setupNode}\n        with:\n          node-version-file: .node-version\n          package-manager-cache: false`;
    expect(setupSteps).toHaveLength(count + auditCount);
    expect(setupSteps.filter((step) => step === fullSetup)).toHaveLength(count);
    expect(setupSteps.filter((step) => step === auditSetup)).toHaveLength(auditCount);
    expect(
      workflow.match(/corepack enable\n          corepack prepare pnpm@11\.24\.0 --activate/g),
    ).toHaveLength(count + auditCount);
    expect(workflow.match(/run: pnpm install --frozen-lockfile\n/g)).toHaveLength(count);
    expect(workflow).not.toMatch(
      /pnpm\/action-setup@|(?<!package-manager-)cache:|registry-url:|NODE_AUTH_TOKEN|ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION/,
    );
  });

  it("keeps the selected application runtime separate from the action runtime", () => {
    const manifest = JSON.parse(read("package.json"));
    expect(read(".node-version").trim()).toBe("24.18.0");
    expect(manifest.engines.node).toBe(">=24.18.0 <25");
    expect(manifest.packageManager).toBe("pnpm@11.24.0");
    expect(manifest.engines.pnpm).toBe("11.24.0");
    expect(manifest.devEngines?.packageManager).toBeUndefined();
  });

  it("preserves the failure-report artifact identity and defaults", () => {
    const workflow = read(".github/workflows/ci.yml");
    const step = workflow.match(
      /      - name: Upload shared SEO checker report\n([\s\S]*?)(?=\n      - name:|\n\n  [a-z-]+:|$)/,
    )?.[1];
    expect(step?.trim()).toBe(
      `if: always()\n        uses: ${artifact}\n        with:\n          name: portal-seo-checker-report\n          path: test-results/**/seo-report.json\n          if-no-files-found: warn`,
    );
    expect(workflow.match(/uses: actions\/upload-artifact@/g)).toHaveLength(2);
  });

  it("partitions every tests/e2e spec without gaps or overlap and pins seo-checker to shard 1", () => {
    const entries = discoverE2eSpecs();
    expect(entries.length).toBeGreaterThanOrEqual(2);

    const partitions = partitionE2eSpecs(entries, 2);
    expect(partitions).toHaveLength(2);
    expect(partitions[0]).toContain("tests/e2e/seo-checker.spec.ts");
    expect(partitions[1]).not.toContain("tests/e2e/seo-checker.spec.ts");

    const combined = partitions.flat().sort((a, b) => a.localeCompare(b));
    const expected = entries.map((entry) => entry.path).sort((a, b) => a.localeCompare(b));
    expect(new Set(combined).size).toBe(expected.length);
    expect(combined).toEqual(expected);
  });
});

const roots: string[] = [];
const environment = {
  PORTAL_DATA_BRANDS: "tiangong_lca",
  SITE_URL: "http://127.0.0.1:4317",
  SUPABASE_URL: "http://127.0.0.1:4328",
  BAIDU_SITE_VERIFICATION: "ci-public-baidu-marker",
};
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), "portal-ci-build-"));
  roots.push(root);
  return root;
};
function fixture() {
  const root = directory();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "--quiet");
  git("config", "user.name", "CI fixture");
  git("config", "user.email", "ci@example.invalid");
  git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(root, "package.json"), '{"private":true}');
  git("add", "package.json");
  git("commit", "--quiet", "-m", "source");
  mkdirSync(join(root, ".next/cache"), { recursive: true });
  writeFileSync(join(root, ".next/BUILD_ID"), "fixture-build");
  writeFileSync(join(root, ".next/cache/expensive"), "not transferable");
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("same-run production build sharing", () => {
  it("restores verified bytes in another checkout path without transferring compiler cache", () => {
    const root = fixture();
    packProductionBuild(root, environment, buildIdentity(root, environment));
    const relocated = directory();
    cpSync(root, relocated, { recursive: true });
    rmSync(join(relocated, ".next"), { recursive: true });
    restoreProductionBuild(relocated, {
      ...environment,
      PORTAL_SEO_EVIDENCE: "1",
      SEO_CHECKER_PATH: "/other-checkout/check.py",
    });
    expect(readFileSync(join(relocated, ".next/BUILD_ID"), "utf8")).toBe("fixture-build");
    expect(existsSync(join(relocated, ".next/cache"))).toBe(false);
  });

  it.each([
    { PORTAL_BRAND: "atlas" },
    { PORTAL_DATA_BRANDS: "bafu" },
    { SITE_URL: "http://127.0.0.1:5000" },
    { SUPABASE_URL: "http://127.0.0.1:5001" },
    { BAIDU_SITE_VERIFICATION: "different-marker" },
    { NEXT_PUBLIC_EXAMPLE: "different-build-input" },
  ])("rejects changed build environment %j before replacing output", (change) => {
    const root = fixture();
    packProductionBuild(root, environment);
    expect(() => restoreProductionBuild(root, { ...environment, ...change })).toThrow(
      "input mismatch",
    );
    expect(existsSync(join(root, ".next/cache/expensive"))).toBe(true);
  });

  it("rejects changed source, changes during compilation, missing archive and corrupted bytes", () => {
    const root = fixture();
    const identity = buildIdentity(root, environment);
    packProductionBuild(root, environment, identity);
    writeFileSync(join(root, "package.json"), '{"private":false}');
    expect(() => restoreProductionBuild(root, environment)).toThrow("input mismatch");
    expect(() => packProductionBuild(root, environment, identity)).toThrow("during compilation");
    writeFileSync(join(root, "package.json"), '{"private":true}');
    writeFileSync(join(root, ".env.local"), "PORTAL_BRAND=atlas");
    expect(() => restoreProductionBuild(root, environment)).toThrow("input mismatch");
    rmSync(join(root, ".env.local"));
    const archive = join(root, "test-results/ci-production-build/next-build.tar.gz");
    writeFileSync(archive, "corrupt");
    expect(() => restoreProductionBuild(root, environment)).toThrow("archive size mismatch");
    packProductionBuild(root, environment);
    const bytes = readFileSync(archive);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    writeFileSync(archive, bytes);
    expect(() => restoreProductionBuild(root, environment)).toThrow("archive digest mismatch");
    rmSync(archive);
    expect(() => restoreProductionBuild(root, environment)).toThrow(/ENOENT/u);
  });

  it("binds both browser jobs to the builder and preserves separate Atlas/full gates", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow.match(/needs: \[plan, browser-build\]/g)).toHaveLength(2);
    expect(workflow.match(/--total 2 --reuse-build/g)).toHaveLength(2);
    expect(workflow).toContain("run: node scripts/run-production-e2e.mjs --build-only");
    expect(
      workflow.match(
        /uses: actions\/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2/g,
      ),
    ).toHaveLength(2);
    expect(
      workflow.match(
        /name: portal-e2e-build-\$\{\{ github.sha \}\}-\$\{\{ github.run_attempt \}\}/g,
      ),
    ).toHaveLength(1);
    // A retried consumer must use the successful producer's artifact, even when run_attempt changes.
    expect(workflow).toContain("build-id: ${{ steps.upload.outputs.artifact-id }}");
    expect(
      workflow.split(
        "artifact-ids: ${{ needs.browser-build.outputs.build-id || 'missing-producer-id' }}",
      ),
    ).toHaveLength(3);
    expect(workflow.match(/digest-mismatch: error/g)).toHaveLength(2);
    const atlas = workflow.split("  atlas-parity:")[1]?.split("  components-shard:")[0];
    expect(atlas).toContain("PORTAL_BRAND: atlas");
    expect(atlas).not.toContain("reuse-build");
    expect(workflow).toContain("needs: [plan, security-audit]");
    expect(workflow).toContain(
      "needs: [plan, security-audit, static, browser, atlas-parity, components]",
    );
  });

  it("classifies source-to-docs renames as full CI lane (fail-closed, --no-renames -z)", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow).toContain('if ! git diff --no-renames --name-only -z "$BASE_SHA" HEAD');
    const stepBody = workflow
      .split("- name: Classify CI lane (fail-closed)")[1]
      ?.split("  static:")[0];
    const runScript = stepBody?.split("        run: |\n")[1];
    expect(runScript).toBeTruthy();
    const script = (runScript ?? "").replace(/^          /gm, "");

    const runClassify = (cwd: string, baseSha: string) => {
      const outPath = join(cwd, ".gh-output");
      writeFileSync(outPath, "");
      execFileSync("bash", ["-c", script], {
        cwd,
        env: {
          ...process.env,
          EVENT_NAME: "pull_request",
          BASE_SHA: baseSha,
          HAS_FULL_LABEL: "false",
          GITHUB_OUTPUT: outPath,
        },
        stdio: "pipe",
      });
      return readFileSync(outPath, "utf8").trim();
    };

    const root = directory();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("config", "user.name", "CI fixture");
    git("config", "user.email", "ci@example.invalid");
    git("config", "core.hooksPath", "/dev/null");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "src/critical.ts"), "export const critical = 1;\n");
    writeFileSync(join(root, "docs/guide.md"), "# Guide\n");
    git("add", "src/critical.ts", "docs/guide.md");
    git("commit", "--quiet", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // 1. Renaming a tracked source file into docs/ MUST trigger full CI (not docs-only)
    git("mv", "src/critical.ts", "docs/critical.ts");
    git("commit", "--quiet", "-m", "rename source into docs");
    expect(runClassify(root, baseSha)).toBe("mode=full");

    // 2. Pure docs-only rename stays docs-only
    const afterSourceMove = git("rev-parse", "HEAD");
    git("mv", "docs/guide.md", "docs/guide-renamed.md");
    git("commit", "--quiet", "-m", "rename doc only");
    expect(runClassify(root, afterSourceMove)).toBe("mode=docs-only");

    // 3. Invalid BASE_SHA fails closed to full
    expect(runClassify(root, "0000000000000000000000000000000000000000")).toBe("mode=full");
  });
});
