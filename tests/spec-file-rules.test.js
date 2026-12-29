// The file a spec is read from is held to the same rules as a `$ref`, and
// has to be an OpenAPI document, before anything is uploaded: on every path
// that uploads. `oasFile` comes from `.restless/settings.json`, which comes
// with the repo, and `.env` is a file too.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setGitRoot } from '../lib/pathGuard.js';
import { readSpecForUpload } from '../lib/oas-bundle.js';
import { uploadPendingArtifacts } from '../lib/project-init.js';
import { pushOas } from '../lib/project-sync.js';
import { createWorld, SPEC, TOKEN } from './helpers/onboarding-stub.js';

const CANARY = 'canary-password-8c1f';
const ENV = `DATABASE_URL=postgres://app:${CANARY}@db.internal/app\nRESTLESS_KEY=rk_live_${CANARY}\n`;
const SECRETS = JSON.stringify({ stripe: { secret: CANARY }, db: { password: CANARY } });

describe('the file a spec is read from', () => {
  let base, repo;
  const write = (rel, body) => {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body));
    return abs;
  };
  const read = (rel) => readSpecForUpload(path.join(repo, rel), rel);
  const refused = (rel, why) => {
    const res = read(rel);
    expect(res.ok, rel).toBe(false);
    expect(res.raw, rel).toBeUndefined();
    expect(res.error, rel).toContain(rel);
    expect(res.error, rel).toContain(why);
    expect(res.error, rel).toContain('Nothing was uploaded');
    expect(JSON.stringify(res), rel).not.toContain(CANARY);
    return res;
  };

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'restless-specfile-')));
    repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    setGitRoot(repo);
    write('.gitignore', '.env\nlocal.secrets.json\ngenerated/\n');
  });
  afterEach(() => {
    setGitRoot(null);
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('is a spec file by name: not a dotfile, and .yaml, .yml or .json', () => {
    write('.env', ENV);
    write('.secrets.yaml', `password: ${CANARY}\n`);
    write('notes.txt', `openapi: 3.0.3\npassword: ${CANARY}\n`);
    write('id_rsa', CANARY);
    refused('.env', 'is a dotfile');
    refused('.secrets.yaml', 'is a dotfile');
    refused('notes.txt', 'is not a .yaml, .yml or .json file');
    refused('id_rsa', 'is not a .yaml, .yml or .json file');
  });

  it('is an OpenAPI document: an object with `openapi` or `swagger` at the top', () => {
    write('config.json', { db: { password: CANARY } });
    write('list.json', [CANARY]);
    write('words.yaml', `just some words ${CANARY}\n`);
    write('empty.yaml', '');
    for (const rel of ['config.json', 'list.json', 'words.yaml', 'empty.yaml']) refused(rel, 'is not an OpenAPI document');
  });

  it('is never sent when it does not parse', () => {
    write('broken.json', `{ "openapi": "3.0.3", "password": "${CANARY}" `);
    write('broken.yaml', `openapi: 3.0.3\n  bad: [indent\npassword: ${CANARY}\n`);
    refused('broken.json', 'could not be read as JSON');
    refused('broken.yaml', 'could not be read as YAML');
  });

  it('reads a spec the way the rest of the CLI and the server do: an unquoted colon in an `example` is not a refusal', async () => {
    const yamlSpec = [
      'openapi: 3.0.3',
      'info: { title: Pets, version: "1" }',
      'paths:',
      '  /pets:',
      '    get:',
      '      responses:',
      '        "404":',
      '          description: missing',
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: string',
      '                example: Error: not found',
      '',
    ].join('\n');
    const { parseOas } = await import('../lib/oas-parse.js');
    const yaml = (await import('js-yaml')).default;
    expect(() => yaml.load(yamlSpec)).toThrow();
    expect(parseOas(yamlSpec, 'yaml').ok).toBe(true);
    write('openapi.yaml', yamlSpec);
    // Sent as it was written: the server makes the same repair when it reads it.
    expect(read('openapi.yaml')).toEqual({ ok: true, raw: yamlSpec, format: 'yaml', bundled: false });
    // The same shape with no `openapi` at the top is still not a spec.
    write('notes.yaml', `title: Pets\n  example: Error: ${CANARY}\n`);
    expect(read('notes.yaml').ok).toBe(false);
  });

  it('is not a file git ignores, and the refusal says what to do', () => {
    write('local.secrets.json', SECRETS);
    write('generated/openapi.json', SPEC);
    refused('local.secrets.json', 'is ignored by git');
    const res = refused('generated/openapi.json', 'is ignored by git');
    expect(res.error).toContain('take it out of .gitignore');
  });

  it('is inside the repo, by real path', () => {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'openapi.json'), SPEC);
    fs.symlinkSync(path.join(outside, 'openapi.json'), path.join(repo, 'linked.json'));
    fs.symlinkSync('loop.json', path.join(repo, 'loop.json'));
    refused('linked.json', 'is outside this repo');
    refused('loop.json', 'is a link that loops back on itself');
    const direct = readSpecForUpload(path.join(outside, 'openapi.json'), 'outside/openapi.json');
    expect(direct.ok).toBe(false);
    expect(direct.error).toContain('is outside this repo');
  });

  it('lets a real spec through as it was written, yaml, json and Swagger 2', () => {
    write('docs/openapi.json', SPEC);
    write('docs/openapi.yaml', 'openapi: 3.1.0\ninfo: { title: Pets, version: "1" }\npaths: {}\n');
    write('docs/swagger.yml', 'swagger: "2.0"\ninfo: { title: Pets, version: "1" }\npaths: {}\n');
    expect(read('docs/openapi.json')).toEqual({ ok: true, raw: SPEC, format: 'json', bundled: false });
    expect(read('docs/openapi.yaml')).toMatchObject({ ok: true, format: 'yaml', bundled: false });
    expect(read('docs/swagger.yml')).toMatchObject({ ok: true, format: 'yaml', bundled: false });
  });

  it('lets our own spec through when the person keeps .restless/ out of git', () => {
    fs.appendFileSync(path.join(repo, '.gitignore'), '.restless/\n');
    write('.restless/openapi.json', SPEC);
    write('.restless/secrets.json', SECRETS);
    expect(read('.restless/openapi.json')).toMatchObject({ ok: true, raw: SPEC });
    refused('.restless/secrets.json', 'is not an OpenAPI document');
  });

  it('a file the person names from outside the repo, to be copied in, is held to every rule but where it is', () => {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'openapi.json'), SPEC);
    fs.writeFileSync(path.join(outside, '.env'), ENV);
    fs.writeFileSync(path.join(outside, 'config.json'), SECRETS);
    expect(readSpecForUpload(path.join(outside, 'openapi.json'), 'openapi.json', { named: true })).toMatchObject({ ok: true, raw: SPEC });
    expect(readSpecForUpload(path.join(outside, '.env'), '.env', { named: true }).error).toContain('is a dotfile');
    expect(readSpecForUpload(path.join(outside, 'config.json'), 'config.json', { named: true }).error).toContain('is not an OpenAPI document');
  });

  it('is not in a dot-folder, and neither is anything a $ref names (.restless/ is ours)', () => {
    const ROOT = { openapi: '3.0.3', info: { title: 'Pets', version: '1' }, paths: {} };
    write('.tool/creds.json', { aws: { secret: CANARY } });
    write('.tool/openapi.json', { ...ROOT, 'x-secret': CANARY });
    write('docs/.private/part.yaml', `secret: ${CANARY}\n`);
    write('a.json', { ...ROOT, components: { schemas: { A: { $ref: '.tool/creds.json' } } } });
    write('b.json', { ...ROOT, components: { schemas: { A: { $ref: 'docs/.private/part.yaml' } } } });
    for (const rel of ['a.json', 'b.json']) {
      const res = read(rel);
      expect(res, rel).toMatchObject({ ok: false, refused: true });
      expect(res.error, rel).toContain('which is in a folder whose name starts with a dot');
      expect(JSON.stringify(res), rel).not.toContain(CANARY);
    }
    refused('.tool/openapi.json', 'is in a folder whose name starts with a dot');
    // Ours: a spec under .restless/, and the parts it is split into.
    write('.restless/parts/a.json', { type: 'object' });
    write('.restless/openapi.json', { ...ROOT, components: { schemas: { A: { $ref: 'parts/a.json' } } } });
    expect(read('.restless/openapi.json')).toMatchObject({ ok: true, bundled: true });
  });

  // The git-ignore rule needs git's answer. No answer is not "not ignored".
  describe('when git gives no answer', () => {
    const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
    const ROOT = { openapi: '3.0.3', info: { title: 'Pets', version: '1' }, paths: {} };

    it('a $ref into a submodule does not let an ignored file through with it', () => {
      const lib = path.join(base, 'lib-repo');
      fs.mkdirSync(lib);
      git(lib, 'init', '-q');
      fs.writeFileSync(path.join(lib, 'schema.json'), JSON.stringify({ type: 'object' }));
      git(lib, 'add', '.');
      git(lib, 'commit', '-q', '-m', 'schema');
      git(repo, 'submodule', '--quiet', 'add', lib, 'vendor');
      write('.gitignore', 'local.settings.json\n');
      write('local.settings.json', { db: { password: CANARY } });
      write('openapi.json', { ...ROOT, components: { schemas: { A: { $ref: 'vendor/schema.json' }, B: { $ref: 'local.settings.json' } } } });
      // The question that has no answer from the top of the repo.
      let status = 0;
      try { execFileSync('git', ['check-ignore', '-q', '--', 'vendor/schema.json'], { cwd: repo, stdio: 'pipe' }); } catch (err) { status = err.status; }
      expect(status).toBe(128);
      refused('openapi.json', 'local.settings.json, which git ignores');
    });

    it('a $ref into a submodule alone is fine: the submodule answers for its own files', () => {
      const lib = path.join(base, 'lib-repo');
      fs.mkdirSync(lib);
      git(lib, 'init', '-q');
      fs.writeFileSync(path.join(lib, 'schema.json'), JSON.stringify({ type: 'object' }));
      git(lib, 'add', '.');
      git(lib, 'commit', '-q', '-m', 'schema');
      git(repo, 'submodule', '--quiet', 'add', lib, 'vendor');
      write('openapi.json', { ...ROOT, components: { schemas: { A: { $ref: 'vendor/schema.json' } } } });
      const res = read('openapi.json');
      expect(res).toMatchObject({ ok: true, bundled: true });
      expect(res.raw).toContain('"type":"object"');
    });

    it('a repo git cannot read refuses the spec and a $ref, naming the file', () => {
      write('openapi.json', ROOT);
      write('parts/a.json', { type: 'object' });
      write('split.json', { ...ROOT, components: { schemas: { A: { $ref: 'parts/a.json' } } } });
      fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
      fs.writeFileSync(path.join(repo, '.git'), 'not a git folder\n');
      const res = refused('openapi.json', 'git could not say whether it is ignored');
      expect(res.refused).toBe(true);
      // .restless/ is ours and never asked about, so it still reads.
      write('.restless/openapi.json', ROOT);
      expect(read('.restless/openapi.json').ok).toBe(true);
      write('.restless/split.json', { ...ROOT, components: { schemas: { A: { $ref: '../parts/a.json' } } } });
      refused('.restless/split.json', 'git could not say whether that file is ignored');
    });

    it('a folder that is not a git repo at all has no ignore rule, and keeps every other rule', () => {
      fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
      setGitRoot(null);
      write('openapi.json', ROOT);
      write('parts/a.json', { type: 'object' });
      write('split.json', { ...ROOT, components: { schemas: { A: { $ref: 'parts/a.json' } } } });
      write('.env', ENV);
      write('leak.json', { ...ROOT, components: { schemas: { A: { $ref: '.env' } } } });
      expect(read('openapi.json').ok).toBe(true);
      expect(read('split.json')).toMatchObject({ ok: true, bundled: true });
      refused('.env', 'is a dotfile');
      expect(read('leak.json')).toMatchObject({ ok: false, refused: true, error: expect.stringContaining('$ref to .env, which is a dotfile') });
    });
  });

  // The two functions every upload goes through.
  describe('nothing is posted', () => {
    const settings = (oasFile) => write('.restless/settings.json', { version: 1, apis: [{ name: 'Pets', rootDir: '.', oasFile, projectId: 'p1' }] });

    for (const [oasFile, body] of [['.env', ENV], ['local.secrets.json', SECRETS], ['config.yaml', `password: ${CANARY}\n`]]) {
      it(`by setup, key or login (the staged upload) for ${oasFile}`, async () => {
        write(oasFile, body);
        settings(oasFile);
        const fetchImpl = vi.fn(async () => new Response('{}', { status: 201 }));
        const res = await uploadPendingArtifacts({ rootDir: repo, projectId: 'p1', setupKey: 'sk1', fetchImpl });
        expect(res.oas).toBe('failed');
        expect(res.error).toContain(oasFile);
        expect(res.error).toContain('Nothing was uploaded');
        for (const call of fetchImpl.mock.calls) {
          expect(String(call[0])).not.toMatch(/\/oas$/);
          expect(JSON.stringify(call[1]?.body ?? '')).not.toContain(CANARY);
        }
      });

      it(`by update or update --refresh (the push) for ${oasFile}`, async () => {
        write(oasFile, body);
        const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
        const res = await pushOas({ rootDir: repo, oasFile, projectId: 'p1', token: 't' });
        expect(res.ok).toBe(false);
        expect(res.error).toContain(oasFile);
        expect(spy).not.toHaveBeenCalled();
      });
    }
  });
});

describe('the real bin, with settings that name a file that is not a spec', () => {
  let world;
  beforeEach(async () => {
    world = await createWorld();
    world.mappedRepo();
    world.installCodex();
    world.writeRepo('.gitignore', '.env\nlocal.secrets.json\n');
    world.writeRepo('.env', ENV);
    world.writeRepo('local.secrets.json', SECRETS);
  });
  afterEach(async () => { await world.close(); });

  const point = (oasFile) => world.writeRepo('.restless/settings.json', {
    apis: [{ name: 'Pets', rootDir: '.', oasFile, language: 'javascript', oasSource: { kind: 'found', path: oasFile } }],
  });
  const nothingLeft = () => {
    expect(world.calls.filter((c) => c.route === 'oas')).toEqual([]);
    expect(JSON.stringify(world.calls)).not.toContain(CANARY);
  };

  for (const oasFile of ['.env', 'local.secrets.json']) {
    it(`init:oas does not upload ${oasFile}, claim, or print the done line`, async () => {
      point(oasFile);
      const res = await world.run(['init:oas', TOKEN]);
      expect(res.status).not.toBe(0);
      nothingLeft();
      expect(world.calls.filter((c) => c.route === 'claim')).toEqual([]);
      expect(res.stdout).not.toContain('Your API is in Restless');
      expect(res.stdout + res.stderr).not.toContain(CANARY);
    });

    it(`key and then login do not upload ${oasFile}`, async () => {
      point(oasFile);
      const key = await world.run(['key', '--json']);
      nothingLeft();
      const login = await world.run(['login', '--json']);
      nothingLeft();
      const said = `${key.stdout}${key.stderr}${login.stdout}${login.stderr}`;
      expect(said).not.toContain(CANARY);
      expect(said).not.toContain('"oas": "uploaded"');
      expect(said).toContain(oasFile);
    });

    it(`register does not take ${oasFile}`, async () => {
      const res = await world.run(['register', '--oas', oasFile]);
      expect(res.status).not.toBe(0);
      nothingLeft();
      expect(res.stdout + res.stderr).not.toContain(CANARY);
      // Not a word of the file is quoted back, not even the start a parser's own message would show.
      const start = fs.readFileSync(path.join(world.repo, oasFile), 'utf8').slice(0, 8);
      expect(res.stdout + res.stderr).not.toContain(start);
      expect(res.stdout + res.stderr).toContain(oasFile);
    });
  }
});
