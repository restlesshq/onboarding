// Two yes/no questions in a row, after a pause in which keys can be typed.
// Run at a pty by tests/typed-ahead.test.js.
import { askYesNo } from '../../lib/ui.js';

await new Promise((resolve) => setTimeout(resolve, 700));
const add = await askYesNo('  Add it? [y/N] ', { defaultValue: false });
const signIn = await askYesNo('  Sign in? [y/N] ', { defaultValue: false });
console.log(`ANSWERS add=${add} signIn=${signIn}`);
process.exit(0);
