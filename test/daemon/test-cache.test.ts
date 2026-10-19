import { describe, test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

const TEST_DIR = "/tmp/agentgrit-test-cache-" + process.pid;
const MISSING_DIR = join(TEST_DIR, "definitely-not-here", String(Date.now()));

function outFile(name: string): string {
  mkdirSync(TEST_DIR, { recursive: true });
  return join(TEST_DIR, `${name}.json`);
}

/** A stand-in for `bun test` whose output we control exactly. */
function fakeSuite(script: string): string[] {
  return ["sh", "-c", script];
}

afterAll(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("repo root resolution", () => {
  test("resolves the checkout this code runs from, not $HOME/agentgrit", async () => {
    const { agentgritRepoRoot } = await import("../../src/adapters/paths");
    const { realpathSync } = await import("fs");

    const root = agentgritRepoRoot();

    // The resolver's whole job: land on a directory that really is this
    // checkout. The old join(HOME, "agentgrit") passes neither assertion
    // from a worktree or any clone that is not ~/agentgrit.
    expect(existsSync(join(root, "src", "daemon", "daemon.ts"))).toBe(true);
    expect(realpathSync(root)).toBe(realpathSync(join(import.meta.dir, "..", "..")));
  });

  test("honours the AGENTGRIT_REPO_ROOT override", async () => {
    const { agentgritRepoRoot } = await import("../../src/adapters/paths");
    const previous = process.env.AGENTGRIT_REPO_ROOT;
    try {
      process.env.AGENTGRIT_REPO_ROOT = TEST_DIR;
      mkdirSync(TEST_DIR, { recursive: true });
      expect(agentgritRepoRoot()).toBe(TEST_DIR);
    } finally {
      if (previous === undefined) delete process.env.AGENTGRIT_REPO_ROOT;
      else process.env.AGENTGRIT_REPO_ROOT = previous;
    }
  });
});

describe("runTestCache", () => {
  test("records a real pass/fail count when the suite output parses", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");
    const out = outFile("measured");

    const result = await runTestCache({
      cwd: TEST_DIR,
      outFile: out,
      command: fakeSuite('echo " 1234 pass"; echo " 2 fail"'),
    });

    expect(result.status).toBe("measured");
    expect(result.pass).toBe(1234);
    expect(result.fail).toBe(2);

    const written = JSON.parse(readFileSync(out, "utf-8"));
    expect(written.status).toBe("measured");
    expect(written.pass).toBe(1234);
  });

  test("UNMEASURED: a spawn failure is recorded with a reason, not as zero passes", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");
    const out = outFile("spawn-failure");

    const result = await runTestCache({
      cwd: TEST_DIR,
      outFile: out,
      command: ["agentgrit-no-such-binary-" + process.pid],
    });

    expect(result.status).toBe("unmeasured");
    expect(result.pass).toBeNull();
    expect(result.reason).toBeTruthy();

    const written = JSON.parse(readFileSync(out, "utf-8"));
    // The bug this replaces wrote {"pass":0,"fail":0} here and called it a
    // measurement. A zero is now impossible to confuse with a real run.
    expect(written.pass).not.toBe(0);
    expect(written.status).toBe("unmeasured");
    expect(typeof written.reason).toBe("string");
  });

  test("UNMEASURED: a non-zero exit with no test summary is recorded with a reason, not as zero passes", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");
    const out = outFile("nonzero-exit");

    const result = await runTestCache({
      cwd: TEST_DIR,
      outFile: out,
      command: fakeSuite('echo "error: could not resolve module" 1>&2; exit 3'),
    });

    expect(result.status).toBe("unmeasured");
    expect(result.pass).toBeNull();
    expect(result.reason).toContain("3");

    const written = JSON.parse(readFileSync(out, "utf-8"));
    expect(written.pass).not.toBe(0);
    expect(written.status).toBe("unmeasured");
  });

  test("UNMEASURED: output the pass/fail regexes cannot parse is recorded with a reason, not as zero passes", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");
    const out = outFile("unparsable");

    const result = await runTestCache({
      cwd: TEST_DIR,
      outFile: out,
      command: fakeSuite('echo "nothing here looks like a test summary"'),
    });

    expect(result.status).toBe("unmeasured");
    expect(result.pass).toBeNull();
    expect(result.fail).toBeNull();

    const written = JSON.parse(readFileSync(out, "utf-8"));
    expect(written.pass).not.toBe(0);
    expect(written.status).toBe("unmeasured");
  });

  test("a failing suite is still a measurement, not UNMEASURED", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");
    const out = outFile("real-failures");

    const result = await runTestCache({
      cwd: TEST_DIR,
      outFile: out,
      command: fakeSuite('echo " 40 pass"; echo " 8 fail"; exit 1'),
    });

    expect(result.status).toBe("measured");
    expect(result.pass).toBe(40);
    expect(result.fail).toBe(8);
  });

  test("a nonexistent cwd surfaces an error to the caller", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");

    expect(existsSync(MISSING_DIR)).toBe(false);
    await expect(
      runTestCache({ cwd: MISSING_DIR, outFile: outFile("missing-cwd-throws"), command: fakeSuite("echo ' 1 pass'") }),
    ).rejects.toThrow(/does not exist/);
  });

  test("a nonexistent cwd leaves a prior result untouched instead of writing a zero", async () => {
    const { runTestCache } = await import("../../src/daemon/daemon");
    const out = outFile("missing-cwd-no-write");
    const prior = JSON.stringify({ status: "measured", pass: 1234, fail: 0 });
    writeFileSync(out, prior, "utf-8");

    let threw = false;
    try {
      await runTestCache({ cwd: MISSING_DIR, outFile: out, command: fakeSuite("echo ' 1 pass'") });
    } catch {
      threw = true;
    }

    expect(threw).toBe(true);
    expect(readFileSync(out, "utf-8")).toBe(prior);
  });
});

describe("shouldRunTestCache", () => {
  test("skips inside a test run so the step cannot re-enter the suite", async () => {
    const { shouldRunTestCache } = await import("../../src/daemon/daemon");
    expect(shouldRunTestCache({ NODE_ENV: "test" })).toBe(false);
  });

  test("runs outside a test run", async () => {
    const { shouldRunTestCache } = await import("../../src/daemon/daemon");
    expect(shouldRunTestCache({})).toBe(true);
    expect(shouldRunTestCache({ NODE_ENV: "production" })).toBe(true);
  });

  test("respects the explicit force and off overrides", async () => {
    const { shouldRunTestCache } = await import("../../src/daemon/daemon");
    expect(shouldRunTestCache({ NODE_ENV: "test", AGENTGRIT_TEST_CACHE: "force" })).toBe(true);
    expect(shouldRunTestCache({ AGENTGRIT_TEST_CACHE: "off" })).toBe(false);
  });
});

describe("daemon module hygiene", () => {
  test("no home-directory lookup remains in the daemon module", () => {
    const source = readFileSync(join(import.meta.dir, "..", "..", "src", "daemon", "daemon.ts"), "utf-8");
    expect(source.includes("process.env.HOME")).toBe(false);
  });
});
