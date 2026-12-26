import { readFileSync } from 'node:fs';

const exactVersion = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
const forkVersion = new RegExp(`^(${exactVersion})-internetisalie\\.[1-9]\\d*(-poc\\.[1-9]\\d*)?$`);

const releasesUrl = 'https://api.github.com/repos/internetisalie/opencode/releases';
const pinStep = 'Follow the manual OpenChamber pin PR step in internetisalie/opencode docs/fork-release.md.';

function isNewer(tag, current) {
  const candidate = tag.match(/\d+/g).map(BigInt);
  const previous = current.match(/\d+/g).map(BigInt);
  const index = candidate.findIndex((part, i) => part !== previous[i]);
  return index !== -1 && candidate[index] > previous[index];
}

async function newestStableOpenCode(fetchPage) {
  const signal = AbortSignal.timeout(30_000);
  let newest;
  // Walk to the first empty page. GitHub's release order is not version order.
  for (let page = 1; ; page++) {
    const response = await fetchPage(`${releasesUrl}?per_page=100&page=${page}`, { signal, redirect: 'error' });
    if (response.status !== 200) throw new Error(`GitHub releases page ${page} returned HTTP ${response.status}`);
    const releases = await response.json();
    if (!Array.isArray(releases)) throw new Error(`Invalid GitHub releases page ${page}`);
    if (!releases.length) {
      if (response.headers.get('link')?.includes('rel="next"')) throw new Error(`Empty intermediate page ${page}`);
      break;
    }
    for (const release of releases) {
      if (release?.draft === true || release?.prerelease === true) continue;
      if (release?.draft !== false || release.prerelease !== false || !release.tag_name?.trim()) {
        throw new Error(`Invalid tag_name, draft or prerelease on GitHub releases page ${page}`);
      }
      const tag = release.tag_name;
      const version = tag.startsWith('v2.') && forkVersion.exec(tag.slice(1));
      if (!version || version[2]) continue;
      if (!release.published_at?.endsWith('Z') || !Number.isFinite(Date.parse(release.published_at))) {
        throw new Error(`Invalid published_at for ${tag}`);
      }
      if (!newest || isNewer(tag, newest)) newest = tag;
    }
  }
  if (!newest) throw new Error('No published stable OpenCode fork release found');
  return newest;
}

export async function checkForkReleaseTag({ tag, appVersion, electronPin, dockerfile, nixTag }, fetchPage = fetch) {
  const release = tag.startsWith('v') && forkVersion.exec(tag.slice(1));
  if (!release || release[1] !== appVersion) {
    throw new Error(`Expected a numbered fork tag for OpenChamber ${appVersion}, got ${tag}`);
  }
  const backend = forkVersion.exec(electronPin?.version ?? '');
  if (!backend || (!release[2] && backend[2])) {
    throw new Error(`Tag ${tag} requires an exact ${release[2] ? 'numbered' : 'stable'} fork OpenCode pin`);
  }
  if (!/^[\da-f]{64}$/.test(electronPin.sha256 ?? '') || /^0+$/.test(electronPin.sha256)) {
    throw new Error('The fork OpenCode pin requires a nonzero SHA-256');
  }
  const dockerPin = /^ENV OPENCODE_VERSION=(\S+) \\\n    OPENCODE_SHA256=(\S+)$/m.exec(dockerfile);
  if (dockerPin?.[1] !== electronPin.version || dockerPin?.[2] !== electronPin.sha256) {
    throw new Error('Docker and Electron must pin the same OpenCode version and SHA-256');
  }
  if (nixTag !== `v${electronPin.version}`) {
    throw new Error('Nix and Electron must pin the same OpenCode tag');
  }
  if (release[2]) return;

  let newest;
  try {
    newest = await newestStableOpenCode(fetchPage);
  } catch (cause) {
    throw new Error(`Cannot verify OpenCode pin ${nixTag}: ${cause.message}. Retry verification. ${pinStep}`, { cause });
  }
  if (nixTag !== newest) {
    throw new Error(`${tag} pins OpenCode ${nixTag}. The newest published stable fork release is ${newest}. ${pinStep} If ${newest} must not be used, a release maintainer can mark it as a prerelease on GitHub. Then run this check again.`);
  }
}

if (import.meta.main) {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const appVersion = JSON.parse(read('packages/web/package.json')).version;
  const { opencodeCli } = JSON.parse(read('packages/electron/package.json'));
  const nixTag = JSON.parse(read('flake.lock')).nodes.opencode.original.ref;
  try {
    await checkForkReleaseTag({ tag: process.argv[2] ?? '', appVersion, electronPin: opencodeCli, dockerfile: read('Dockerfile'), nixTag });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
