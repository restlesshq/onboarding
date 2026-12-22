import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { fixContext } from '../lib/test-diagnosis.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// The SDK reads the request body off the stream, so a parser registered above it leaves logs bodyless.
describe('Express middleware order in what the installer is told', () => {
  it('registers the SDK above express.json() in the guide', () => {
    const section = read('docs/sdks/javascript.md').split('## Setup - Express')[1].split('\n## ')[0];
    const code = section.match(/```js\n([\s\S]*?)```/)[1];
    expect(code).toContain('app.use(sdk.setup(');
    expect(code.indexOf('app.use(sdk.setup(')).toBeLessThan(code.indexOf('app.use(express.json())'));
  });

  it('says so in the setup prompt', () => {
    expect(read('prompts/setup-sdk.md')).toContain('**above** everything else, including body parsing');
  });

  it('says so in the no-sdk fix guidance', () => {
    const { guidance } = fixContext('no-sdk', { localBase: 'http://localhost:3000' });
    expect(guidance).toContain('before body parsing');
  });
});
