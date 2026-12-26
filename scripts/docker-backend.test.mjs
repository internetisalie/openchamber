import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkForkReleaseTag } from './check-fork-release.mjs';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const electron = JSON.parse(readFileSync(new URL('../packages/electron/package.json', import.meta.url), 'utf8'));
const nixTag = JSON.parse(readFileSync(new URL('../flake.lock', import.meta.url), 'utf8')).nodes.opencode.original.ref;
const pin = /^ENV OPENCODE_VERSION=(\S+) \\\n    OPENCODE_SHA256=(\S+)$/m.exec(dockerfile);
const verificationStage = dockerfile.split('FROM opencode-pin AS opencode-verified\n')[1]?.split('\nFROM ')[0];
const verification = /^RUN ([\s\S]+)$/m.exec(verificationStage ?? '')?.[1].replace(/\\\n\s*/g, ' ');

test('Docker uses one concrete numbered fork version and SHA-256 matching Electron', () => {
  assert.ok(pin, 'Missing authoritative Docker backend pin');
  assert.match(pin[1], /^\d+\.\d+\.\d+-internetisalie\.[1-9]\d*(?:-poc\.[1-9]\d*)?$/);
  assert.match(pin[2], /^[a-f0-9]{64}$/);
  assert.notEqual(pin[2], '0'.repeat(64));
  assert.equal(pin[1], electron.opencodeCli.version);
  assert.equal(pin[2], electron.opencodeCli.sha256);
  assert.equal((dockerfile.match(/^ENV OPENCODE_VERSION=/gm) ?? []).length, 1);
  assert.equal((dockerfile.match(/^\s*OPENCODE_SHA256=/gm) ?? []).length, 1);
  assert.doesNotMatch(dockerfile, /^ARG OPENCODE_(?:VERSION|SHA256)(?:=|\s|$)/m);
});

const candidate = (version) => `#!/bin/sh\nprintf executed > candidate-executed\nprintf '%s\\n' 'opencode v${version}'\n`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function verifyCandidate(bytes, expectedHash, expectedVersion) {
  assert.ok(verification, 'Missing Docker RUN verification command');
  const root = mkdtempSync(path.join(os.tmpdir(), 'docker-backend-'));
  try {
    writeFileSync(path.join(root, 'opencode'), bytes, { mode: 0o755 });
    const result = spawnSync('sh', ['-c', verification], {
      cwd: root,
      env: { ...process.env, OPENCODE_SHA256: expectedHash, OPENCODE_VERSION: expectedVersion },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.error, undefined);
    return { status: result.status, stderr: result.stderr, executed: existsSync(path.join(root, 'candidate-executed')) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Docker verification accepts matching candidate bytes and exact version', () => {
  const bytes = candidate('2.2.3-internetisalie.1');
  const result = verifyCandidate(bytes, sha256(bytes), '2.2.3-internetisalie.1');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.executed, true);
});

test('Docker verification rejects a wrong candidate hash before executing it', () => {
  const accepted = candidate('2.2.3-internetisalie.1');
  const changed = `${accepted}# changed bytes\n`;
  const result = verifyCandidate(changed, sha256(accepted), '2.2.3-internetisalie.1');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /checksum did NOT match/);
  assert.equal(result.executed, false);
});

test('Docker verification rejects a wrong candidate version with a matching checksum', () => {
  const bytes = candidate('2.0.32-internetisalie.1');
  const result = verifyCandidate(bytes, sha256(bytes), '2.2.3-internetisalie.1');
  assert.notEqual(result.status, 0);
  assert.equal(result.executed, true);
});

test('Docker verification rejects a failed version probe even when its output matches', () => {
  const bytes = `${candidate('2.2.3-internetisalie.1')}exit 1\n`;
  const result = verifyCandidate(bytes, sha256(bytes), '2.2.3-internetisalie.1');
  assert.notEqual(result.status, 0);
  assert.equal(result.executed, true);
});

test('Docker verification rejects bare versions and extra version text', () => {
  for (const output of ['2.2.3-internetisalie.1', 'opencode v2.2.3-internetisalie.1 extra']) {
    const bytes = `#!/bin/sh\nprintf '%s\\n' '${output}'\n`;
    assert.notEqual(verifyCandidate(bytes, sha256(bytes), '2.2.3-internetisalie.1').status, 0);
  }
});

const stableTag = 'v2.7.2-internetisalie.1';
const candidateTag = 'v2.7.2-internetisalie.1-poc.2';
const offline = () => assert.fail('Unexpected GitHub request');

function published(tag) {
  return { tag_name: tag, draft: false, prerelease: false, published_at: '2026-12-26T02:32:40Z' };
}

function pages(...responses) {
  let page = 0;
  return (url) => {
    assert.equal(url, `https://api.github.com/repos/internetisalie/opencode/releases?per_page=100&page=${++page}`);
    return responses[page - 1] ?? Response.json([]);
  };
}

test('numbered candidate image tags accept the checked-in backend pin offline', async () => {
  await checkForkReleaseTag({ tag: candidateTag, appVersion: '2.7.2', electronPin: electron.opencodeCli, dockerfile, nixTag }, offline);
});

function checkPin(version, fetchPage, tag = stableTag) {
  return checkForkReleaseTag({
    tag, appVersion: '2.7.2', electronPin: { ...electron.opencodeCli, version },
    dockerfile: dockerfile.replace(pin[1], version), nixTag: `v${version}`,
  }, fetchPage);
}

test('production tags reject PoC and dev pins even when both packages agree', async () => {
  const poc = '2.3.2-internetisalie.42-poc.1';
  const dev = '2.3.2-internetisalie.dev';
  await checkPin(poc, offline, candidateTag);
  await assert.rejects(checkPin(poc, offline), /exact stable/);
  await assert.rejects(checkPin(dev, offline), /exact stable/);
  await assert.rejects(checkPin(dev, offline, candidateTag), /exact numbered/);
});

test('production tag requires an exact stable fork pin and matching nonzero checksum', async () => {
  // Fixture metadata only. The Linux release job separately verifies the downloaded artifact.
  const fixture = { version: '2.3.2-internetisalie.42', sha256: sha256('release policy fixture') };
  const fixtureDockerfile = dockerfile.replace(pin[1], fixture.version).replace(pin[2], fixture.sha256);
  const check = (overrides, docker = fixtureDockerfile, tag = 'v2.3.2-internetisalie.42') =>
    checkForkReleaseTag({ tag: stableTag, appVersion: '2.7.2', electronPin: { ...fixture, ...overrides }, dockerfile: docker, nixTag: tag },
      pages(Response.json([published('v2.3.2-internetisalie.42')])));
  await check({});
  await assert.rejects(check({ sha256: undefined }), /requires a nonzero SHA-256/);
  await assert.rejects(check({ sha256: '0'.repeat(64) }), /requires a nonzero SHA-256/);
  await assert.rejects(check({}, fixtureDockerfile.replace(fixture.sha256, sha256('different'))), /same OpenCode version and SHA-256/);
  await assert.rejects(check({}, fixtureDockerfile.replace(fixture.version, '2.3.2-internetisalie.43')), /same OpenCode version and SHA-256/);
  await assert.rejects(check({}, fixtureDockerfile, 'v2.3.2-internetisalie.42-poc.1'), /same OpenCode tag/);
  await assert.rejects(checkPin(fixture.version, offline, 'v2.7.3-internetisalie.1'), /Expected a numbered fork tag/);
});

test('stable tags reject stale and unpublished pins and name the manual pin PR', async () => {
  const releases = [published('v2.6.4-internetisalie.5'), published('v2.6.4-internetisalie.6')];
  for (const version of ['2.6.4-internetisalie.5', '2.6.4-internetisalie.7']) {
    await assert.rejects(checkPin(version, pages(Response.json(releases))), (error) => {
      assert.ok(error.message.includes(version));
      assert.match(error.message, /newest published stable fork release is v2\.6\.4-internetisalie\.6/);
      assert.match(error.message, /manual OpenChamber pin PR.*internetisalie\/opencode docs\/fork-release\.md/);
      return true;
    });
  }
});

test('stable tags use the highest numeric version and fork number across all pages', async () => {
  const list = () => pages(
    Response.json([published('v2.9.99-internetisalie.99'), published('v2.10.9-internetisalie.99')]),
    Response.json([published('v2.10.10-internetisalie.9'), published('v2.10.10-internetisalie.10')]),
    Response.json([published('v2.10.10-internetisalie.2')]),
  );
  await checkPin('2.10.10-internetisalie.10', list());
  await assert.rejects(checkPin('2.10.9-internetisalie.99', list()), /v2\.10\.10-internetisalie\.10/);
});

test('stable tags ignore drafts, prereleases, PoCs and unrelated or malformed tags', async () => {
  await checkPin('2.6.4-internetisalie.6', pages(Response.json([
    published('v2.6.4-internetisalie.6'),
    { ...published('v2.6.4-internetisalie.7'), draft: true, published_at: null },
    { ...published('v2.6.4-internetisalie.8'), prerelease: true },
    published('v2.6.4-internetisalie.9-poc.1'), published('v2.7.0-internetisalie.0'),
    published('v2.7.0-internetisalie.01'), published('v2.7.0'), published('v3.0.0-internetisalie.1'),
  ])));
});

test('stable tags fail closed when verification is unavailable, empty or incomplete', async () => {
  const current = published('v2.6.4-internetisalie.6');
  const check = (fetchPage) => checkPin('2.6.4-internetisalie.6', fetchPage);
  await assert.rejects(check(pages()), /No published stable/);
  await assert.rejects(check(pages(Response.json([published('v2.6.4-internetisalie.6-poc.1')]))), /No published stable/);
  await assert.rejects(check(() => { throw new Error('offline'); }), /Cannot verify.*offline.*pin PR/);
  await assert.rejects(check(pages(Response.json([current]), Response.json([], { status: 403 }))), /page 2 returned HTTP 403/);
  const gap = Response.json([], { headers: { link: '<https://api.github.com/repos/internetisalie/opencode/releases?page=3>; rel="next"' } });
  await assert.rejects(check(pages(Response.json([current]), gap)), /Empty intermediate page 2/);
  await assert.rejects(check(pages(new Response('['))), /Cannot verify/);
  await assert.rejects(check(pages(Response.json({}))), /Invalid GitHub releases page/);
  for (const field of ['draft', 'prerelease', 'tag_name', 'published_at']) {
    const malformed = { ...published('v2.6.4-internetisalie.7'), [field]: undefined };
    await assert.rejects(check(pages(Response.json([current, malformed]))), new RegExp(`Cannot verify.*${field}`));
  }
});
