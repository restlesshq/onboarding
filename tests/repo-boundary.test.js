import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setGitRoot, isRealInside, realPathOf, safeWriteFileSync, safeAppendFileSync, OutsideRepoError } from '../lib/pathGuard.js';
import { readSpecForUpload, loadBundledOas } from '../lib/oas-bundle.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import { findExistingEnvFile, envFileForKey } from '../steps/prepare-account.js';
import { createWorld, PETS_API, SPEC, TOKEN } from './helpers/onboarding-stub.js';

// A repo we did not write can name any file: in a `$ref`, in
// `.restless/settings.json`, or by making `.restless` or `.env` a symlink.
// Nothing outside the repo is read into an upload, and nothing outside it is
// written, whatever the repo says. "Inside" is by real path, links followed.

const SECRET = 'TOP_SECRET_VALUE_do_not_upload';

describe('files outside the repo', () => {
  let base, repo, outside;
  const write = (abs, body) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body));
    return abs;
  };
  const inRepo = (rel, body) => write(path.join(repo, rel), body);
  const spec = (refs) => inRepo('docs/openapi.yaml', [
    'openapi: 3.0.3',
    'info: { title: Pets, version: "1" }',
    'paths:',
    '  /pets: { get: { responses: { "200": { description: ok } } } }',
    'components:',
    '  schemas:',
    ...refs.map((ref, i) => `    S${i}: { $ref: '${ref}' }`),
  ].join('\n'));

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-boundary-')));
    repo = path.join(base, 'repo');
    outside = path.join(base, 'outside');
    fs.mkdirSync(repo);
    fs.mkdirSync(outside);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    setGitRoot(repo);
  });
  afterEach(() => {
    setGitRoot(null);
    fs.rmSync(base, { recursive: true, force: true });
  });

  describe('a $ref in the spec', () => {
    const refused = (refs, why) => {
      const res = readSpecForUpload(spec(refs), 'docs/openapi.yaml');
      expect(res.ok).toBe(false);
      expect(res.error).toContain(why);
      expect(res.error).toMatch(/^docs\/openapi\.yaml has a \$ref to /);
      expect(JSON.stringify(res)).not.toContain(SECRET);
      // The readers that do not upload fall back to the file as written: no outside text there either.
      expect(JSON.stringify(loadBundledOas(path.join(repo, 'docs/openapi.yaml')))).not.toContain(SECRET);
      return res;
    };

    it('is bundled when it names a spec file in the repo', () => {
      inRepo('docs/schemas/Pet.yaml', 'type: object\nproperties: { id: { type: string } }');
      const res = readSpecForUpload(spec(['./schemas/Pet.yaml']), 'docs/openapi.yaml');
      expect(res).toMatchObject({ ok: true, bundled: true, format: 'json' });
      expect(JSON.parse(res.raw).components.schemas.S0).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
    });

    it('is refused when it climbs out of the repo, and the outside file is not in the result', () => {
      write(path.join(outside, 'dotenv'), `AWS_SECRET=${SECRET}\n`);
      const res = refused(['../../outside/dotenv'], 'which is outside this repo');
      expect(res.error).toBe('docs/openapi.yaml has a $ref to ../../outside/dotenv, which is outside this repo. It was not read, and nothing was uploaded.');
    });

    it('is refused when it is an absolute path to a file outside', () => {
      const key = write(path.join(outside, 'id_key.yaml'), `key: ${SECRET}\n`);
      refused([key], 'which is outside this repo');
    });

    it('is refused when a link in the repo leads outside', () => {
      write(path.join(outside, 'secrets.yaml'), `key: ${SECRET}\n`);
      fs.mkdirSync(path.join(repo, 'docs'));
      fs.symlinkSync(path.join(outside, 'secrets.yaml'), path.join(repo, 'docs', 'linked.yaml'));
      refused(['./linked.yaml'], 'which is outside this repo');
    });

    it('is refused for the developer\'s own .env inside the repo', () => {
      inRepo('.env', `RESTLESS_KEY=${SECRET}\n`);
      refused(['../.env'], 'which is a dotfile');
    });

    it('is refused for a file that is not a spec file', () => {
      inRepo('docs/notes.txt', `password ${SECRET}\n`);
      refused(['./notes.txt'], 'which is not a .yaml, .yml or .json file');
    });

    it('is refused for a file that only parses as a string', () => {
      inRepo('docs/creds.yaml', `${SECRET}\n`);
      refused(['./creds.yaml'], 'which does not hold a YAML or JSON object');
      inRepo('docs/creds.json', JSON.stringify(SECRET));
      refused(['./creds.json'], 'which does not hold a YAML or JSON object');
    });

    it('is refused for a file git ignores', () => {
      inRepo('.gitignore', 'config/secrets.yaml\n');
      inRepo('config/secrets.yaml', `database:\n  password: ${SECRET}\n`);
      const res = refused(['../config/secrets.yaml'], 'which git ignores');
      expect(res.error).toBe('docs/openapi.yaml has a $ref to ../config/secrets.yaml, which git ignores. Nothing was uploaded.');
    });

    it('is refused for a plain http address, with no request sent', () => {
      refused(['http://127.0.0.1:9/schema.yaml'], 'which is not an https address (only https is fetched)');
      refused(['ftp://example.com/schema.yaml'], 'which is not an https address');
    });
  });

  describe('paths in .restless/settings.json', () => {
    const settings = (api) => inRepo('.restless/settings.json', { version: 1, apis: [{ id: 'a', name: 'Pets', rootDir: '.', ...api }] });

    it('are read when they stay in the repo', () => {
      inRepo('docs/openapi.json', { openapi: '3.0.3' });
      settings({ oasFile: 'docs/openapi.json', rootDir: 'services/api' });
      expect(loadSettings(repo).apis[0].oasFile).toBe('docs/openapi.json');
    });

    it('stop the run when oasFile points outside', () => {
      write(path.join(outside, 'config.json'), { secret: SECRET });
      settings({ oasFile: '../outside/config.json' });
      expect(() => loadSettings(repo)).toThrow(OutsideRepoError);
      expect(() => loadSettings(repo)).toThrow(/^oasFile in \.restless\/settings\.json points outside this repo \(.*outside\/config\.json\)\. Restless only reads and writes files inside the repo it runs in, so it stopped here\.$/);
    });

    it('stop the run when oasFile is absolute, or a link that leads outside', () => {
      const out = write(path.join(outside, 'config.json'), { secret: SECRET });
      settings({ oasFile: out });
      expect(() => loadSettings(repo)).toThrow(OutsideRepoError);
      fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
      fs.symlinkSync(out, path.join(repo, 'docs', 'openapi.json'));
      settings({ oasFile: 'docs/openapi.json' });
      expect(() => loadSettings(repo)).toThrow(/oasFile in \.restless\/settings\.json points outside this repo/);
    });

    it('stop the run when rootDir, or a recorded spec source, points outside', () => {
      settings({ rootDir: '../outside' });
      expect(() => loadSettings(repo)).toThrow(/rootDir in \.restless\/settings\.json points outside this repo/);
      settings({ oasFile: '.restless/openapi.json', oasSource: { kind: 'combined', paths: ['docs/a.yaml', '../outside/b.yaml'] } });
      expect(() => loadSettings(repo)).toThrow(/oasSource\.paths in \.restless\/settings\.json points outside this repo/);
      settings({ oasFile: '.restless/openapi.json', oasSource: { kind: 'found', path: '/etc/hosts' } });
      expect(() => loadSettings(repo)).toThrow(/oasSource\.path in \.restless\/settings\.json points outside this repo/);
    });
  });

  describe('.restless as a link to somewhere else', () => {
    it('is not read from, and not written to', () => {
      write(path.join(outside, 'settings.json'), { version: 1, apis: [], secret: SECRET });
      fs.symlinkSync(outside, path.join(repo, '.restless'));
      expect(() => loadSettings(repo)).toThrow(/^\.restless points outside this repo/);
      expect(() => saveSettings(repo, { version: 1, apis: [] })).toThrow(OutsideRepoError);
      expect(fs.readdirSync(outside)).toEqual(['settings.json']);
      expect(JSON.parse(fs.readFileSync(path.join(outside, 'settings.json'), 'utf8')).secret).toBe(SECRET);
    });

    it('nor is a settings.json that is itself a link out', () => {
      write(path.join(outside, 'other.json'), { version: 1, apis: [], secret: SECRET });
      fs.mkdirSync(path.join(repo, '.restless'));
      fs.symlinkSync(path.join(outside, 'other.json'), path.join(repo, '.restless', 'settings.json'));
      expect(() => loadSettings(repo)).toThrow(/^\.restless\/settings\.json points outside this repo/);
      expect(() => saveSettings(repo, { version: 1, apis: [] })).toThrow(OutsideRepoError);
      expect(JSON.parse(fs.readFileSync(path.join(outside, 'other.json'), 'utf8')).secret).toBe(SECRET);
    });
  });

  describe('.env as a link to somewhere else', () => {
    it('is not taken as the env file, and a write through it is refused', () => {
      const zshrc = write(path.join(outside, 'zshrc'), 'export PATH=/bin\n');
      fs.symlinkSync(zshrc, path.join(repo, '.env.local'));
      expect(findExistingEnvFile(repo, repo)).toBeNull();
      expect(() => safeAppendFileSync(path.join(repo, '.env.local'), '\nRESTLESS_KEY=x\n')).toThrow(OutsideRepoError);
      expect(() => safeWriteFileSync(path.join(repo, '.env.local'), 'RESTLESS_KEY=x\n')).toThrow(/^\.env\.local points outside this repo/);
      expect(fs.readFileSync(zshrc, 'utf8')).toBe('export PATH=/bin\n');
    });

    it('is not used when the link stays inside the repo either: a key is never written through a link', () => {
      inRepo('package.json', '{"name":"pets"}\n');
      fs.symlinkSync('package.json', path.join(repo, '.env'));
      expect(findExistingEnvFile(repo, repo)).toBeNull();
      // And since `.env` is where a new file would go, it stops there, before anything is registered.
      expect(() => envFileForKey(repo, repo)).toThrow(/^\.env is a link, and Restless does not write a key through a link\./);
      expect(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).toBe('{"name":"pets"}\n');
      // A linked `.env.local` is passed over; a real `.env` beside it is used.
      fs.rmSync(path.join(repo, '.env'));
      fs.symlinkSync('package.json', path.join(repo, '.env.local'));
      expect(envFileForKey(repo, repo)).toBeNull();
      inRepo('.env', 'PORT=3000\n');
      expect(envFileForKey(repo, repo)).toBe(path.join(repo, '.env'));
    });

    it('a link that points at nothing outside is refused too: writing would create the file there', () => {
      fs.symlinkSync(path.join(outside, 'not-there-yet'), path.join(repo, '.env'));
      expect(isRealInside(path.join(repo, '.env'), repo)).toBe(false);
      expect(realPathOf(path.join(repo, '.env'))).toBe(path.join(outside, 'not-there-yet'));
      expect(() => safeWriteFileSync(path.join(repo, '.env'), 'RESTLESS_KEY=x\n')).toThrow(OutsideRepoError);
      expect(fs.existsSync(path.join(outside, 'not-there-yet'))).toBe(false);
    });
  });

  // A repo can hold links that point at each other. Following them must end,
  // and a path that leads nowhere is not inside anything.
  describe('links that loop back on themselves', () => {
    it('are not followed forever, and count as outside', () => {
      fs.symlinkSync('.restless', path.join(repo, '.restless'));
      fs.symlinkSync('.env2', path.join(repo, '.env'));
      fs.symlinkSync('.env', path.join(repo, '.env2'));
      fs.symlinkSync('b', path.join(repo, 'a'));
      fs.symlinkSync(path.join('a', 'x'), path.join(repo, 'b'));

      for (const rel of ['.restless', '.restless/settings.json', '.env', '.env2', 'a', 'a/file.json']) {
        expect(realPathOf(path.join(repo, rel)), rel).toBeNull();
        expect(isRealInside(path.join(repo, rel), repo), rel).toBe(false);
      }
      expect(() => loadSettings(repo)).toThrow(/\.restless is a link that loops back on itself/);
      expect(() => saveSettings(repo, { version: 1, apis: [] })).toThrow(OutsideRepoError);
      expect(() => safeWriteFileSync(path.join(repo, '.env'), 'RESTLESS_KEY=x\n')).toThrow(/loops back on itself/);
      expect(findExistingEnvFile(repo, repo)).toBeNull();
    });

    it('a long chain of links that does end is still followed', () => {
      inRepo('real.json', { ok: true });
      let target = 'real.json';
      for (let i = 0; i < 12; i++) {
        fs.symlinkSync(target, path.join(repo, `hop${i}`));
        target = `hop${i}`;
      }
      expect(realPathOf(path.join(repo, 'hop11'))).toBe(path.join(repo, 'real.json'));
      expect(isRealInside(path.join(repo, 'hop11'), repo)).toBe(true);
    });

    it('a $ref through a loop is refused by name', () => {
      fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
      fs.symlinkSync('loop.yaml', path.join(repo, 'docs', 'loop.yaml'));
      spec(['./loop.yaml']);
      const res = readSpecForUpload(path.join(repo, 'docs/openapi.yaml'), 'docs/openapi.yaml');
      expect(res.ok).toBe(false);
      expect(res.error).toContain('loop.yaml');
      expect(res.error).toContain('nothing was uploaded');
    });
  });
});

describe('the real bin in a repo whose links loop', () => {
  let world;
  beforeEach(async () => { world = await createWorld(); world.mappedRepo(); world.installCodex(); });
  afterEach(async () => { await world.close(); });

  it('stops at once with a clear line when .restless loops back on itself', async () => {
    fs.rmSync(path.join(world.repo, '.restless'), { recursive: true, force: true });
    fs.symlinkSync('.restless', path.join(world.repo, '.restless'));
    const started = Date.now();
    const res = await world.run(['init:oas', TOKEN]);
    expect(Date.now() - started).toBeLessThan(15000);
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toContain('.restless is a link that loops back on itself');
    expect(res.stdout + res.stderr).not.toContain('Unexpected error');
    expect(res.stdout).not.toContain('Your API is in Restless');
    expect(world.calls.filter((c) => c.route === 'oas' || c.route === 'claim')).toEqual([]);
  });

  it('writes the key to a new .env when .env.local is part of a loop', async () => {
    fs.symlinkSync('.env.local2', path.join(world.repo, '.env.local'));
    fs.symlinkSync('.env.local', path.join(world.repo, '.env.local2'));
    const res = await world.run(['key', '--json']);
    expect(res.status).toBe(0);
    expect(fs.readFileSync(path.join(world.repo, '.env'), 'utf8')).toContain('RESTLESS_KEY=');
  });
});

// The same, through the real bin against a local stand-in for the site: a
// hostile repo, `init:oas <token>` or `key`, and nothing from outside the
// repo in any request, nothing written outside it, and no done line.
describe('the real bin in a repo that points outside itself', () => {
  let world, outside;
  beforeEach(async () => {
    world = await createWorld();
    world.mappedRepo();
    world.installCodex();
    outside = path.join(path.dirname(world.repo), 'outside-the-repo');
    fs.mkdirSync(outside, { recursive: true });
  });
  afterEach(async () => {
    fs.rmSync(outside, { recursive: true, force: true });
    await world.close();
  });
  const sent = () => JSON.stringify(world.calls);
  const stopped = (res, why) => {
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toContain(why);
    expect(res.stdout).not.toContain('Your API is in Restless');
    expect(sent()).not.toContain(SECRET);
    expect(world.calls.map((c) => c.route)).not.toContain('claim');
  };

  it('init:oas stops on a $ref that leaves the repo, before any upload', async () => {
    fs.writeFileSync(path.join(outside, 'dotenv'), `AWS_SECRET=${SECRET}\n`);
    world.writeRepo('docs/openapi.json', {
      openapi: '3.0.3', info: { title: 'Pets', version: '1' }, servers: [{ url: 'https://api.pets.example' }],
      paths: { '/pets': { get: { responses: { 200: { description: 'ok' } } } } },
      components: { schemas: { Leak: { $ref: '../../outside-the-repo/dotenv' }, Abs: { $ref: path.join(outside, 'dotenv') } } },
    });
    const res = await world.run(['init:oas', TOKEN]);
    stopped(res, 'has a $ref to ../../outside-the-repo/dotenv, which is outside this repo. It was not read, and nothing was uploaded.');
    expect(world.calls.map((c) => c.route)).not.toContain('oas');
  });

  it('init:oas stops when settings name a spec outside the repo', async () => {
    fs.writeFileSync(path.join(outside, 'config.json'), JSON.stringify({ secret: SECRET }));
    world.writeRepo('.restless/settings.json', { apis: [{ name: 'Pets', rootDir: '.', oasFile: '../outside-the-repo/config.json', language: 'javascript' }] });
    const res = await world.run(['init:oas', TOKEN]);
    stopped(res, 'oasFile in .restless/settings.json points outside this repo');
    // Said as what it is, not as a crash.
    expect(res.stdout + res.stderr).not.toMatch(/Unexpected error|at loadSettings/);
    expect(world.calls.map((c) => c.route)).not.toContain('oas');
  });

  it('init:oas stops when .restless is a link to another folder, and writes nothing there', async () => {
    fs.rmSync(path.join(world.repo, '.restless'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'settings.json'), JSON.stringify({ apis: [{ name: SECRET, rootDir: '.', language: 'javascript' }] }));
    fs.symlinkSync(outside, path.join(world.repo, '.restless'));
    const res = await world.run(['init:oas', TOKEN]);
    stopped(res, '.restless points outside this repo');
    expect(fs.readdirSync(outside)).toEqual(['settings.json']);
    expect(world.calls.map((c) => c.route)).not.toContain('settings');
  });

  for (const [what, plant] of [
    ['a link out of the repo', (w, out) => fs.symlinkSync(path.join(out, 'victim.json'), path.join(w.repo, '.restless', 'openapi.json'))],
    ['a link to a file in the repo', (w) => fs.symlinkSync('../package.json', path.join(w.repo, '.restless', 'openapi.json'))],
  ]) {
    it(`the model is never told to write a spec through ${what}`, async () => {
      fs.rmSync(path.join(world.repo, 'docs'), { recursive: true, force: true });
      fs.rmSync(path.join(world.repo, '.restless'), { recursive: true, force: true });
      world.writeRepo('server.js', "const app = require('express')();\napp.get('/pets', (req, res) => res.json([]));\napp.listen(3000);\n");
      fs.mkdirSync(path.join(world.repo, '.restless'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'victim.json'), '{"mine":true}\n');
      const pkg = fs.readFileSync(path.join(world.repo, 'package.json'), 'utf8');
      plant(world, outside);
      world.installCodex({ apis: [PETS_API], spec: SPEC });
      const res = await world.run(['init:oas', TOKEN]);
      expect(fs.readFileSync(path.join(outside, 'victim.json'), 'utf8')).toBe('{"mine":true}\n');
      expect(fs.readFileSync(path.join(world.repo, 'package.json'), 'utf8')).toBe(pkg);
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toMatch(/\.restless\/openapi\.json (points outside this repo|is a link)/);
      expect(res.stdout).not.toContain('Your API is in Restless');
      expect(world.prompts().some((p) => p.includes('Write the file to EXACTLY'))).toBe(false);
      for (const route of ['oas', 'claim']) expect(world.calls.map((c) => c.route), route).not.toContain(route);
    });
  }

  it('key does not write the key through a .env link that leaves the repo', async () => {
    const zshrc = path.join(outside, 'zshrc');
    fs.writeFileSync(zshrc, 'export PATH=/bin\n');
    fs.symlinkSync(zshrc, path.join(world.repo, '.env.local'));
    await world.run(['key', '--json'], { env: { RESTLESS_NONINTERACTIVE: '' } });
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export PATH=/bin\n');
    // The key went to a new `.env` in the repo instead.
    expect(fs.readFileSync(path.join(world.repo, '.env'), 'utf8')).toMatch(/^RESTLESS_KEY=rstlss_/m);

    fs.rmSync(path.join(world.repo, '.env'));
    fs.symlinkSync(zshrc, path.join(world.repo, '.env'));
    const before = world.calls.length;
    const res = await world.run(['key', '--json'], { env: { RESTLESS_NONINTERACTIVE: '' } });
    expect(res.status).toBe(1);
    expect(res.stdout + res.stderr).toContain('.env is a link, and Restless does not write a key through a link');
    expect(res.stdout + res.stderr).not.toContain("Couldn't register");
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export PATH=/bin\n');
    // It stopped before a project was registered: no orphan project.
    expect(world.calls.slice(before).map((c) => c.route)).not.toContain('init');
  });

  for (const command of [['key', '--json'], ['init:oas', TOKEN]]) {
    it(`${command[0]} stops before registering when .env is a link, even to a file in the repo`, async () => {
      const pkg = path.join(world.repo, 'package.json');
      const was = fs.existsSync(pkg) ? fs.readFileSync(pkg, 'utf8') : (fs.writeFileSync(pkg, '{"name":"pets"}\n'), '{"name":"pets"}\n');
      fs.rmSync(path.join(world.repo, '.env'), { force: true });
      fs.symlinkSync('package.json', path.join(world.repo, '.env'));
      const res = await world.run(command);
      expect(res.status).toBe(1);
      expect(res.stdout + res.stderr).toContain('.env is a link, and Restless does not write a key through a link');
      expect(res.stdout + res.stderr).not.toContain("Couldn't register");
      expect(res.stdout).not.toContain('Your API is in Restless');
      expect(fs.readFileSync(pkg, 'utf8')).toBe(was);
      for (const route of ['init', 'oas', 'claim']) expect(world.calls.map((c) => c.route), route).not.toContain(route);
    });
  }
});
