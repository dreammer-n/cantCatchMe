// Guards against a failed frame seen in the field: a map change deletes every drawing whose name starts with `prop:`
// (releasePropDrawings), so a drawing that does not depend on the map, drawn once and kept by a sprite (the lucky die,
// the helicopter's barrels), must never be called `prop:`. A sprite left holding a deleted texture fails every frame.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
  if (ok) pass += 1;
  else fail += 1;
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const files = [];
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((d) => (d.isDirectory() ? walk(join(dir, d.name)) : d.name.endsWith('.js') && files.push(join(dir, d.name))));
walk(SRC);

// Where a `prop:` name is made: only the map's own props (Scenery.propKey).
const users = files
  .filter((f) => /[`'"]prop:[a-z$]/.test(readFileSync(f, 'utf8')))
  .map((f) => f.slice(SRC.length + 1).replace(/\\/g, '/'))
  .sort();
check('only the map\'s own props are named `prop:` (Scenery.js)', JSON.stringify(users) === JSON.stringify(['render/Scenery.js']), users.join());

// Everything drawn once and kept (die, helicopter drops) uses the `fixed:` name, which a map change leaves alone.
const text = (f) => readFileSync(join(SRC, f), 'utf8');
check('the lucky die and the helicopter\'s drops are `fixed:` drawings', /fixed:die/.test(text('scenes/GameScene.js')) && /fixed:dropbarrel/.test(text('render/HelicopterView.js')) && /fixed:dropstrip/.test(text('render/HelicopterView.js')));
check('a map change clears `prop:` drawings and nothing `fixed:`', /startsWith\('prop:'\)/.test(text('render/lowpoly.js').split('export function releasePropDrawings')[1].split('export function releaseOtherViews')[0]) && !/fixed:/.test(text('render/lowpoly.js').split('export function releasePropDrawings')[1].split('export function releaseOtherViews')[0]));

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
