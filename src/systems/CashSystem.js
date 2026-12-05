import { CASH } from '../config/tuning.js';
import { lerp } from '../utils/math.js';
import { isOnScreen } from './SpawnSystem.js';
import { nearestRoadPoint } from './WorldLayout.js';

const road = { x: 0, y: 0, northSouth: true };

// Cash on the road (CASH), as pure logic: every few seconds a trail of coins is laid along a road ahead of the car,
// out of sight, for the player to go and collect. Each coin pays CASH.value coins (RunStats.cash, then coinsForRun).
// Coins are pooled; GameScene draws them (updateCash).
export class Cash {
  constructor() {
    this.coins = Array.from({ length: CASH.pool }, () => ({ active: false, x: 0, y: 0, age: 0, phase: 0 }));
  }

  reset() {
    for (const coin of this.coins) coin.active = false;
    this.next = CASH.firstAt;
  }

  // Every step of a running run. view: the camera ({ cx, cy, halfW, halfH }), to lay trails out of sight.
  update(sim, dt, view) {
    const player = sim.player;
    const reach = CASH.radius * player.scale;
    for (const coin of this.coins) {
      if (!coin.active) continue;
      coin.age += dt;
      const dx = coin.x - player.x;
      const dy = coin.y - player.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < reach * reach && !player.isFalling) {
        coin.active = false;
        sim.stats.cash += CASH.value;
        sim.emit('cash', { x: coin.x, y: coin.y, value: CASH.value });
      } else if (coin.age > CASH.lifeSeconds || d2 > CASH.loseDistance * CASH.loseDistance) coin.active = false;
    }
    if (sim.spawner.lesson) return; // a lesson of the first drive keeps the road to itself
    this.next -= dt;
    if (this.next > 0) return;
    this.next = this.layTrail(sim, view) ? lerp(CASH.everyMin, CASH.everyMax, sim.rng()) : 0.5;
  }

  // A line of coins along a road ahead, on its middle or in a lane. Coins that would sit in a prop or a hole are left
  // out. Returns whether any was laid.
  layTrail(sim, view) {
    const player = sim.player;
    const speed = Math.hypot(player.vx, player.vy);
    if (speed < 60) return false;
    const dirX = player.vx / speed;
    const dirY = player.vy / speed;
    const distance = lerp(CASH.ahead[0], CASH.ahead[1], sim.rng());
    nearestRoadPoint(player.x + dirX * distance, player.y + dirY * distance, road);
    const lane = sim.rng() < 0.5 ? 0 : (sim.rng() < 0.5 ? -1 : 1) * CASH.lane;
    // Along the road, the way the car would drive it from where it is.
    const alongX = road.northSouth ? 0 : Math.sign(road.x - player.x) || 1;
    const alongY = road.northSouth ? Math.sign(road.y - player.y) || 1 : 0;
    let laid = 0;
    for (let i = 0; i < CASH.perTrail; i += 1) {
      const x = road.x + alongX * i * CASH.spacing + (road.northSouth ? lane : 0);
      const y = road.y + alongY * i * CASH.spacing + (road.northSouth ? 0 : lane);
      if (!sim.chunks.contains(x, y) || isOnScreen(x, y, view, 40) || !sim.world.isClear(x, y, CASH.clearance)) continue;
      const coin = this.coins.find((candidate) => !candidate.active);
      if (!coin) break;
      Object.assign(coin, { active: true, x, y, age: 0, phase: i * 0.12 });
      laid += 1;
    }
    return laid > 0;
  }
}
