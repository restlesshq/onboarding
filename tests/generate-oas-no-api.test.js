import { describe, it, expect } from 'vitest';
import { noApiFatalMessage, noApiFoundMessage, scanFailedMessage } from '../steps/generate-oas.js';

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

describe('noApiFoundMessage', () => {
  it('keeps the old question when the model could not say what the repo is', () => {
    for (const repoKind of ['unknown', 'api', 'empty', undefined, 42]) {
      const { lines, question } = noApiFoundMessage({ repoKind });
      expect(lines).toEqual([]);
      expect(question).toBe("We couldn't find any APIs. Can you point us at one?");
    }
  });

  it('names a docs site as the wrong repo, with the reason and where to run instead', () => {
    const { lines, question } = noApiFoundMessage({
      repoKind: 'docs',
      repoKindReason: 'Docusaurus site, 140 Markdown pages under docs/, no server',
      cliName: 'api',
    });
    const body = strip(lines.join('\n'));
    expect(body).toContain('This looks like a documentation site, not the server that serves your API.');
    expect(body).toContain('Docusaurus site, 140 Markdown pages under docs/, no server');
    expect(body).toContain('run npx api init from there instead');
    expect(question).toBe('Is the API somewhere in this repo after all?');
  });

  it('covers a frontend and a library the same way', () => {
    expect(strip(noApiFoundMessage({ repoKind: 'frontend' }).lines[0])).toContain('a frontend with no server');
    expect(strip(noApiFoundMessage({ repoKind: 'library' }).lines[0])).toContain('a library or SDK');
  });

  it('omits the reason line when the model gave none', () => {
    const { lines } = noApiFoundMessage({ repoKind: 'docs' });
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe('');
  });
});

describe('scanFailedMessage', () => {
  it('blames the agent run, not the repo, and quotes what the agent said', () => {
    const { headline, details } = scanFailedMessage('  API Error: 400 this model is not supported\n');
    expect(headline).toBe('Your agent stopped before it could look through your code.');
    expect(details).toEqual(['It said: API Error: 400 this model is not supported']);
  });
});

// The same reading of the repo with nobody to ask: a failure, not a question.
describe('noApiFatalMessage', () => {
  it('names the wrong kind of repo, with the reason', () => {
    const { headline, details } = noApiFatalMessage({ repoKind: 'docs', repoKindReason: 'Docusaurus site, no server' });
    expect(headline).toBe('This looks like a documentation site, not the server that serves your API.');
    expect(details).toEqual(['Docusaurus site, no server', "Run this from the repo that holds your API's server code."]);
  });

  it('says where it looked, and how to point it somewhere else', () => {
    expect(noApiFatalMessage({ repoKind: 'unknown' }).headline).toBe("We couldn't find an API in this repo.");
    expect(noApiFatalMessage({ repoKind: 'unknown', apiDir: './services/billing/' }).headline)
      .toBe("We couldn't find an API in services/billing.");
    expect(noApiFatalMessage({}).details.join(' ')).toContain('--api <dir>');
  });

  it('blames the scan, not the repo, when it ran out of turns', () => {
    const { headline, details } = noApiFatalMessage({ repoKind: 'docs', ranOutOfTurns: true });
    expect(headline).toBe('The scan ran out of turns before it found an API in this repo.');
    expect(details[0]).toContain('--api <dir>');
  });

  it('asks nothing: every line is a statement', () => {
    for (const args of [{ repoKind: 'docs' }, { repoKind: 'unknown' }, { ranOutOfTurns: true }]) {
      const { headline, details } = noApiFatalMessage(args);
      expect([headline, ...details].join(' ')).not.toContain('?');
    }
  });
});
