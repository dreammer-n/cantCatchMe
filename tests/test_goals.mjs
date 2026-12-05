// Something to aim for in a run (owner, 2026-12-05): cash on the road, a die that waits to be driven to, everything
// speeding up as the run goes on, and HUNTER, which turns the tables on the police.
import { ChaseSimulation, T, fixedMap } from './simkit.mjs';

const { CASH, HUNTER, POWERUP, RUN_PACE } = T;
const { coinsForRun } = await import('../src/systems/ScoreSystem.js');
const { Missions } = await import('../src/systems/Missions.js');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
  if (ok) pass += 1;
  else fail += 1;
}

const handling = T.HANDLING_PRESETS.balanced;
const offView = { cx: -1e6, cy: -1e6, halfW: 1, halfH: 1 };
function quiet() {
  const s = new ChaseSimulation({ layout: fixedMap([]), handling });
  s.spawner.cooldown = 1e6;
  s.spawner.nextRoadblock = 1e6;
  s.spawner.nextSpikes = 1e6;
  s.powerUps.timer = 1e6;
  s.helicopter.nextArrival = 1e6;
  s.helicopter.flybyDone = true;
  return s;
}
function run(s, seconds, input = {}) {
  const events = [];
  for (let t = 0; t < seconds; t += 1 / 60) for (const e of s.step(1 / 60, { steer: 0, ...input }, offView)) events.push({ ...e });
  return events;
}
const drive = (s, x, y, heading = 0, speed = 300) => {
  s.player.reset(x, y, heading);
  s.player.launch(speed);
};
const cop = (s, x, y, heading = 0) => s.spawnPolice(x, y, heading, { role: 'chaser', speedFactor: 1, turnDeg: 120, aimSide: 0, launchShare: 0.8 });

// ---- The pace -----------------------------------------------------------------------------------
{
  const s = quiet();
  drive(s, 0, 0);
  run(s, 0.1);
  check('the run starts at its usual speed', s.player.pace < 1.001);
  s.time = 200;
  const events = run(s, 0.1);
  const police = cop(s, 600, 0);
  run(s, 0.1);
  check('everything is faster later in the run', s.player.pace > 1.15 && police.model.pace === s.player.pace, `x${s.player.pace.toFixed(2)}`);
  check('SPEED UP! when a new step is reached', events.some((e) => e.type === 'paceUp'));
  const t = quiet();
  drive(t, 0, 0);
  run(t, 0.1);
  t.time = RUN_PACE.speed[1][0] - 0.05;
  check('not at the start, only from the first step on', !run(t, 0.02).some((e) => e.type === 'paceUp') && run(t, 0.1).some((e) => e.type === 'paceUp'));
  // The car really goes faster: its speed settles near the paced top speed.
  const u = quiet();
  drive(u, 0, 0);
  u.time = 400;
  run(u, 4);
  check('the car reaches the faster top speed', u.player.speed > handling.topSpeed * 1.2, `${u.player.speed.toFixed(0)} against ${handling.topSpeed}`);
}

// ---- Cash on the road ---------------------------------------------------------------------------
{
  const s = quiet();
  drive(s, 0, 0, 0); // on a north-south road (x = 0), going north
  run(s, CASH.firstAt + 0.2);
  const coins = s.cash.coins.filter((c) => c.active);
  check('a trail of coins is laid ahead', coins.length === CASH.perTrail, `${coins.length}`);
  const onRoad = (v) => Math.abs(v - Math.round(v / T.WORLD.cell) * T.WORLD.cell) <= CASH.lane + 1;
  check('on a road, ahead of the car', coins.every((c) => (onRoad(c.x) || onRoad(c.y)) && c.y < s.player.y - CASH.ahead[0] * 0.5));
  // Drive straight through it.
  const first = coins[0];
  const last = coins[coins.length - 1];
  const along = Math.atan2(last.x - first.x, -(last.y - first.y)); // heading from the first coin to the last
  drive(s, first.x - Math.sin(along) * 200, first.y + Math.cos(along) * 200, along);
  const events = run(s, 4);
  const got = events.filter((e) => e.type === 'cash').length;
  check('driving through collects them', got === CASH.perTrail && s.stats.cash === CASH.perTrail * CASH.value, `${got} coins, ${s.stats.cash} cash`);
  const summary = s.stats.summary();
  check('cash is paid with the run', coinsForRun(summary).total === coinsForRun({ ...summary, cash: 0 }).total + summary.cash);
  Missions.startRun('suburb');
  check('missions can ask for cash', Missions.value({ kind: 'cash' }, s.stats) === s.stats.cash);
  const lesson = quiet();
  lesson.spawner.lesson = { police: 0 };
  drive(lesson, 0, 0, 0);
  run(lesson, CASH.firstAt + 2);
  check('none during a lesson of the first drive', lesson.cash.coins.every((c) => !c.active));
}

// ---- The die waits on the road ------------------------------------------------------------------
{
  const s = quiet();
  drive(s, 300, 0, 0);
  s.powerUps.timer = 0;
  run(s, 0.05);
  const crate = s.powerUps.crate;
  const at = { x: crate.x, y: crate.y };
  check('a die appears', crate.active);
  drive(s, at.x + 900, at.y, Math.PI); // well clear of it, going south
  s.player.launch(0);
  run(s, 1);
  check('it stays where it is', crate.active && crate.x === at.x && crate.y === at.y);
  const gone = run(s, POWERUP.lifeSeconds);
  const goneAt = gone.findIndex((e) => e.type === 'crateGone');
  check('missed, it goes, and another comes sooner', goneAt >= 0 && gone.slice(goneAt).some((e) => e.type === 'crateSpawn') && POWERUP.missedRetry < POWERUP.interval);
  const t = quiet();
  drive(t, 300, 0, 0);
  t.powerUps.nextKind = 'shockwave';
  t.powerUps.timer = 0;
  run(t, 0.05);
  const before = Math.hypot(t.powerUps.crate.x - t.player.x, t.powerUps.crate.y - t.player.y);
  drive(t, t.player.x, t.player.y, Math.PI);
  const caught = run(t, 6).some((e) => e.type === 'pickup');
  check("a lesson's die still chases the car", caught, `from ${before.toFixed(0)} away`);
}

// ---- HUNTER -------------------------------------------------------------------------------------
{
  const s = quiet();
  drive(s, 0, 0, 0, 250);
  const ahead = cop(s, 0, -400, Math.PI); // coming at the car
  const far = cop(s, 0, -HUNTER.reach - 400, Math.PI);
  run(s, 0.1);
  s.powerUps.give('hunter');
  const used = s.step(1 / 60, { steer: 0, activatePowerUp: true }, offView).map((e) => ({ ...e }));
  check('HUNTER is used', used.some((e) => e.type === 'power' && e.kind === 'hunter') && s.powerUps.hunting);
  check('police close by take flight; far ones do not', ahead.scared && !far.scared);
  const d0 = Math.hypot(ahead.model.x - s.player.x, ahead.model.y - s.player.y);
  s.player.reset(s.player.x, s.player.y, Math.PI / 2); // drive off sideways, so it is not rammed
  s.player.launch(80);
  run(s, 2.5);
  const d1 = Math.hypot(ahead.model.x - s.player.x, ahead.model.y - s.player.y);
  check('they run away', ahead.alive && d1 > d0, `${d0.toFixed(0)} -> ${d1.toFixed(0)}`);
  check('slower than usual', ahead.model.boost === HUNTER.fleeSpeedShare);
  run(s, HUNTER.seconds);
  check('then they turn and chase again', !s.powerUps.hunting && !ahead.scared && ahead.model.boost === 1);
}
{
  // Ramming: wrecked, bounty paid, the player drives on.
  const s = quiet();
  drive(s, 0, 0, 0, 300);
  const prey = cop(s, 0, -160, 0);
  prey.model.launch(0);
  run(s, 0.02);
  s.powerUps.give('hunter');
  s.step(1 / 60, { steer: 0, activatePowerUp: true }, offView);
  prey.model.launch(0);
  const events = run(s, 1.5);
  check('ramming one wrecks it and pays a bounty', !prey.alive && prey.cause === 'hunted' && s.stats.bounty === HUNTER.bounty && events.some((e) => e.type === 'bounty'));
  check('the player is never busted by it', s.state === 'running' && s.player.speed > 200, `${s.player.speed.toFixed(0)}`);
  check('bounties are paid with the run', coinsForRun(s.stats.summary()).pickups === HUNTER.bounty);
}
{
  // A head-on hit at speed would bust the player; during HUNTER it wrecks the police car instead.
  const s = quiet();
  drive(s, 0, 0, 0, 320);
  s.powerUps.give('hunter');
  s.step(1 / 60, { steer: 0, activatePowerUp: true }, offView);
  const ram = cop(s, 0, -200, Math.PI);
  ram.model.launch(320);
  ram.calm(); // spawned after it was used: not running, coming straight on
  run(s, 1);
  check('even one coming head on', !ram.alive && s.state === 'running');
}
{
  // The name and every new line can be drawn in the game's lettering.
  const { readFileSync } = await import('node:fs');
  const font = readFileSync(new URL('../src/ui/displayFont.js', import.meta.url), 'utf8');
  const drawable = (text) => [...text].every((c) => c === ' ' || /[A-Z0-9]/.test(c) || font.includes(`'${c}': [`) || font.includes(`"${c}": [`));
  const texts = [POWERUP.names.hunter, T.TUTORIAL.tips.hunter.head, T.TUTORIAL.tips.hunter.body, T.TUTORIAL.tips.cash.head, T.TUTORIAL.tips.cash.body, 'SPEED UP!', 'CASH: 24', `BOUNTY +${HUNTER.bounty}`, T.MISSIONS.kinds.cash.text.replace('{n}', '20')];
  check('every new line can be drawn', texts.every(drawable), texts.filter((t) => !drawable(t)).join(' | '));
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
