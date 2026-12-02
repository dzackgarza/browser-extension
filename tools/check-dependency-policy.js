#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const config = fs.readFileSync(join(root, '.yarnrc.yml'), 'utf8');
const { packageManager } = JSON.parse(
  fs.readFileSync(join(root, 'package.json'), 'utf8'),
);
const yarn = join(
  root,
  '.yarn/releases',
  `${packageManager.replace('@', '-')}.cjs`,
);
const scratch = fs.mkdtempSync(join(tmpdir(), 'dependency-policy-'));
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('YARN_')),
  ),
  YARN_IGNORE_PATH: '1',
  YARN_ENABLE_COLORS: '0',
};

async function install(name, dependency, extraConfig = '', overrides = {}) {
  const cwd = join(scratch, name);
  fs.mkdirSync(cwd);
  const home = join(scratch, `${name}-home`);
  fs.mkdirSync(home);
  fs.writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ private: true, dependencies: dependency }),
  );
  fs.writeFileSync(join(cwd, '.yarnrc.yml'), `${config}\n${extraConfig}`);
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      [yarn, 'install', '--no-immutable'],
      {
        cwd,
        env: { ...env, HOME: home, ...overrides },
        timeout: 60_000,
      },
    );
    return { cwd, status: 0, output: stdout + stderr };
  } catch (error) {
    if (typeof error.code !== 'number') {
      throw error;
    }
    return { cwd, status: error.code, output: error.stdout + error.stderr };
  }
}

const name = 'dependency-policy-fixture';
const version = '1.0.0';
const packageDir = join(scratch, 'package');
const archivePath = join(scratch, 'package.tgz');
const payload = 'dependency-policy fixture\n';
const manifest = { name, version };
let registry;
try {
  const git = await install('git', {
    fixture: 'https://example.invalid/fixture.git#commit=deadbeef',
  });
  assert.notEqual(git.status, 0, git.output);
  assert.match(git.output, /blocked.*approvedGitRepositories/);

  fs.mkdirSync(packageDir);
  fs.writeFileSync(join(packageDir, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(join(packageDir, 'payload.txt'), payload);
  await exec('tar', ['-czf', archivePath, '-C', scratch, 'package']);
  const archive = fs.readFileSync(archivePath);
  const shasum = createHash('sha1').update(archive).digest('hex');
  let published = new Date(Date.now() - 60_000).toISOString();
  registry = createServer((req, res) => {
    if (req.url === `/${name}`) {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: version },
          versions: {
            [version]: {
              ...manifest,
              dist: {
                tarball: `${origin}/${name}/-/${name}-${version}.tgz`,
                shasum,
              },
            },
          },
          time: { [version]: published },
        }),
      );
    } else if (req.url === `/${name}/-/${name}-${version}.tgz`) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.end(archive);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${registry.address().port}`;
  const registryConfig = `npmRegistryServer: ${origin}\nunsafeHttpWhitelist: [127.0.0.1]\n`;
  const dependency = { [name]: version };

  function assertInstalled(result) {
    assert.equal(result.status, 0, result.output);
    assert.equal(
      fs.readFileSync(
        join(result.cwd, 'node_modules', name, 'payload.txt'),
        'utf8',
      ),
      payload,
    );
  }

  assertInstalled(
    await install('fresh-control', dependency, registryConfig, {
      YARN_NPM_MINIMAL_AGE_GATE: '0',
    }),
  );
  const fresh = await install('fresh', dependency, registryConfig);
  assert.notEqual(fresh.status, 0, fresh.output);
  assert.match(fresh.output, /All versions satisfying.*are quarantined/);

  published = new Date(Date.now() - 48 * 60 * 60_000).toISOString();
  assertInstalled(await install('old', dependency, registryConfig));
  for (const [key, expected] of [
    ['approvedGitRepositories', []],
    ['npmMinimalAgeGate', 1440],
  ]) {
    const { stdout } = await exec(
      process.execPath,
      [yarn, 'config', '--json', key],
      { cwd: git.cwd, env: { ...env, HOME: join(scratch, 'git-home') } },
    );
    assert.deepEqual(JSON.parse(stdout).effective, expected, key);
  }
  console.log('Yarn dependency policy checks passed.');
} finally {
  if (registry) {
    registry.close();
  }
  fs.rmSync(scratch, { recursive: true, force: true });
}
