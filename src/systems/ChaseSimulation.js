import { Car } from '../entities/Car.js';
import { Airstrike } from '../entities/Airstrike.js';
import { Helicopter } from '../entities/Helicopter.js';
import { PoliceCar } from '../entities/PoliceCar.js';
import { PARKED_CARS, handlingFor, CAR_SIZE, AIRSTRIKE, ARMOR, RAMP, BEARCAT, BLACKOUT, SLICK, COLLISION, CONES, CRASH, EXPLOSION, FLAT_TIRE, FREEZE, GIANT, NEAR_MISS, PHYSICS, PILLARS, POLICE, REVIVE, ROADBLOCK, START, VOID, WRECK, WRECK_KNOCK, CHUNKS, HELICOPTER, HELICOPTER_COVER, HUNTER, RUN_PACE, WORLD, WOODS_MAP } from '../config/tuning.js';
import { createRng, tableLookup, wrapAngle } from '../utils/math.js';
import { Cash } from './CashSystem.js';
import { ChunkManager, resetCone } from './ChunkManager.js';
import { CAR_REACH, StaticWorld, carContact, collideCars, collideWithWorld, keepInsideHole, rampHeightAt, rampSurfaceAt } from './CollisionSystem.js';
import { fleePolice, steerPolice } from './PolicePursuit.js';
import { PowerUps } from './PowerUpSystem.js';
import { RunStats } from './ScoreSystem.js';
import { NORMAL_PACE, SpawnDirector, fragilityAt, isOnScreen, toughnessAt } from './SpawnSystem.js';
import { nearestRoadPoint } from './WorldLayout.js';

// One chase, as pure game logic (no Phaser, no drawing, no sound), so it can be tested and
// tuned in plain JavaScript. The game scene calls step() every frame and turns the returned
// events (wrecks, crashes, pickups ...) into effects and sounds.
//
// Run states: 'running' -> 'crashed' (the player's car is wrecked; police keep moving).
const MAX_SUBSTEP = 1 / 60;

export class ChaseSimulation {
  constructor({ layout, handling }) {
    // How a run is paced: HARD START, and how many police the map has (SpawnSystem.difficultyAt). Set before reset.
    this.pace = NORMAL_PACE;
    this.world = new StaticWorld();
    this.chunks = new ChunkManager(layout, this.world);
    this.player = new Car(handling);
    this.playerBody = { model: this.player, isPlayer: true };
    // DECOY: a copy of the player's car that drives off on its own. Not a body: nothing touches it.
    this.decoy = { active: false, time: 0, car: new Car(handling) };
    this.police = [];
    this.bodies = []; // player + police on the map, kept sorted by x for the collision sweep
    this.spawner = new SpawnDirector();
    this.powerUps = new PowerUps();
    this.helicopter = new Helicopter();
    this.airstrike = new Airstrike();
    this.shattering = [];
    this.hunted = []; // police rammed this step during HUNTER, wrecked after the collision sweep
    this.cash = new Cash();
    this.spikeStrips = Array.from({ length: ROADBLOCK.maxSpikes }, () => ({ active: false, x: 0, y: 0, heading: 0, time: 0, shape: null }));
    this.stats = new RunStats();
    this.events = [];
    this.result = { impact: 0, shape: null };
    this.explosions = [];
    this.touchingCar = null;
    this.onConeTouch = (shape) => this.knockCone(shape, this.touchingCar);
    this.car = null; // the car the player has chosen (CARS); null = plain handling, for tests
    this.reset(1);
  }

  // Takes effect at the next reset, when the player's car is put back on the road.
  setCar(car) {
    this.car = car;
    this.player.setHandling(handlingFor(car));
    this.decoy.car.setHandling(handlingFor(car));
  }

  // Shields the car starts a run with.
  get maxArmor() {
    return this.car ? this.car.armor || 0 : 0;
  }

  get playerMass() {
    return COLLISION.playerMass * (this.car ? this.car.mass : 1);
  }

  // A hit harder than this wrecks the player's car.
  get playerCrashImpact() {
    return CRASH.playerImpact * (this.car ? this.car.durability : 1) * toughnessAt(this.stats.time, this.pace);
  }

  // The same against walls and props: tougher early in a normal run too, but less so (HEAT.propToughness).
  get playerPropImpact() {
    return CRASH.playerImpact * (this.car ? this.car.durability : 1) * toughnessAt(this.stats.time, this.pace, 'prop');
  }

  // A hit harder than this wrecks a police car against another car (easier early in a normal run: HEAT.fragility).
  get policeCarImpact() {
    return CRASH.policeCarImpact * fragilityAt(this.stats.time, this.pace) * this.sturdyPolice;
  }

  setPace(pace) {
    this.pace = { ...NORMAL_PACE, ...pace };
  }

  reset(seed) {
    this.rng = createRng(seed);
    this.time = 0;
    this.state = 'running';
    this.crash = null;
    this.revived = false; // a run has one second chance
    this.safeTime = 0; // seconds left in which nothing can wreck the player (after a revive)
    this.sturdyPolice = 1; // police take this many times the usual hit to wreck (the KABOOM lesson, while they close in)
    this.pinnedTime = 0;
    this.player.baseScale = this.car ? this.car.scale : 1;
    this.player.reset(START.x, START.y, 0);
    this.player.mass = this.playerMass;
    this.player.plowing = this.car ? this.car.plows : false;
    this.player.armor = this.maxArmor;
    for (const police of this.police) police.release();
    this.bodies.length = 0;
    this.bodies.push(this.playerBody);
    this.chunks.update(START.x, START.y);
    for (const cone of this.cones) resetCone(cone);
    this.spawner.reset(this.pace);
    this.powerUps.reset(this);
    this.helicopter.reset(this);
    this.airstrike.reset();
    this.cash.reset();
    this.paceStep = 0; // how many of RUN_PACE's steps the run has passed (SPEED UP! at each new one)
    for (const strip of this.spikeStrips) this.removeSpikeStrip(strip);
    this.stats.reset();
    this.events.length = 0;
  }

  // Every breakable prop on the loaded chunks.
  get cones() {
    return this.chunks.cones;
  }

  emit(type, data) {
    data.type = type;
    this.events.push(data);
    return data;
  }

  get alivePolice() {
    let count = 0;
    for (const police of this.police) if (police.alive) count += 1;
    return count;
  }

  // Police actually chasing the player: not parked roadblocks. This is what HEAT.police counts.
  get pursuers() {
    let count = 0;
    for (const police of this.police) if (police.alive && !police.parked) count += 1;
    return count;
  }

  get bearcats() {
    let count = 0;
    for (const police of this.police) if (police.alive && police.armored) count += 1;
    return count;
  }

  get activeCars() {
    return this.bodies.length - 1;
  }

  // input: { steer, activatePowerUp }. view: { cx, cy, halfW, halfH } (camera, screen units).
  // Returns this frame's events (the array is reused next frame).
  step(frameSeconds, input, view) {
    this.events.length = 0;
    const count = Math.max(1, Math.ceil(frameSeconds / MAX_SUBSTEP));
    const dt = frameSeconds / count;
    if (input.activatePowerUp && this.state === 'running' && !this.player.isFalling) this.powerUps.activate(this);
    for (let i = 0; i < count; i += 1) this.substep(dt, input.steer, view);
    return this.events;
  }

  // Everything's speed at this point of the run (RUN_PACE): the player, the decoy and the police alike.
  get paceNow() {
    return tableLookup(RUN_PACE.speed, this.time);
  }

  substep(dt, steer, view) {
    const running = this.state === 'running';
    const player = this.player;
    const pace = this.paceNow;
    player.pace = pace;
    this.decoy.car.pace = pace;

    // 1. Driving.
    if (player.isFalling) {
      player.fall(dt, VOID.fallSeconds, VOID.fallFriction);
      keepInsideHole(player, VOID.fallInset);
    } else if (player.air > 0) {
      this.fly(player, dt, null);
    } else if (running) player.stepFor(steer, dt, PHYSICS.maxStepSeconds);
    else player.slide(dt, WRECK.friction, WRECK.spinFriction);
    this.chunks.update(player.x, player.y);
    this.powerUps.tick(this, dt);
    this.helicopter.update(this, dt);
    this.airstrike.update(this, dt);
    for (const police of this.police) {
      if (police.alive) {
        this.drivePolice(police, dt);
      } else if (police.state === 'wreck') {
        if (police.model.isFalling) {
          police.model.fall(dt, VOID.fallSeconds, VOID.fallFriction);
          keepInsideHole(police.model, VOID.fallInset);
        } else {
          police.model.slide(dt, WRECK.friction, WRECK.spinFriction);
        }
        police.wreckTime += dt;
      }
    }

    // 2. Cars against props and holes.
    if (player.isFalling) {
      if (running && player.fallProgress >= 1) this.crashPlayer('void');
    } else {
      this.collidePlayerWithWorld(running, dt);
    }
    for (const police of this.police) {
      if (!police.active || police.model.isFalling) continue;
      this.touchingCar = police.model;
      const rampBefore = police.model.rampShape;
      collideWithWorld(police.model, this.world, this.result, this.onConeTouch);
      if (police.alive) this.rideRamp(police.model, rampBefore, dt);
      if (this.result.voidShape) {
        police.model.startFall(this.result.voidShape);
        this.wreckPolice(police, 'void');
      } else if (police.alive && this.result.impact > this.obstacleLimit(police, this.result.shape)) {
        this.wreckPolice(police, 'obstacle');
      }
    }

    // 3. Cars against each other (sweep along x: only neighbours are tested).
    this.collideBodies();
    this.runExplosions();

    // 4. Rules that look at the whole run. A falling player's clock has stopped.
    if (this.state === 'running' && !player.isFalling) {
      this.time += dt;
      this.safeTime = Math.max(0, this.safeTime - dt);
      this.stats.time = this.time;
      this.stats.distance += player.speed * dt;
      this.checkPinned(dt);
      this.checkNearMisses(dt);
      this.powerUps.update(this, dt);
      this.cash.update(this, dt, view);
      this.spawner.update(this, dt, view);
      this.checkPace();
    }
    this.stats.update(dt);
    this.updatePoliceLife(dt, view);
    this.updateCones(dt, view);
    this.updateSpikeStrips(dt, view);
  }

  // In the air off a ramp: no grip, so no steering and no engine; the car carries on as it left the ramp, rolling
  // over as fast as it left rolling. On landing it keeps most of its speed, unless it comes down on its side or
  // its roof: then it is over. police: the police car this is, or null for the player.
  fly(car, dt, police) {
    car.x += car.vx * dt;
    car.y += car.vy * dt;
    car.roll += car.rollRate * dt;
    car.air -= dt;
    if (car.air > 0) return;
    car.air = 0;
    const tilt = Math.abs(wrapAngle(car.roll));
    const fall = Math.abs(car.airVz - RAMP.gravity * car.airTotal); // how fast it comes down
    car.roll = 0;
    car.rollRate = 0;
    if (tilt > (RAMP.flipDeg * Math.PI) / 180) {
      if (police) this.wreckPolice(police, 'flipped');
      else this.crashPlayer('flipped');
      return;
    }
    const keep = RAMP.landingKeep * (tilt > (RAMP.roughDeg * Math.PI) / 180 ? RAMP.roughKeep : 1);
    car.vx *= keep;
    car.vy *= keep;
    this.emit('land', { x: car.x, y: car.y, player: !police, impact: fall + tilt * 120 });
  }

  // Up on a ramp: the height under each wheel gives the car its height, nose angle and tilt, and gravity slows it
  // on the way up (and speeds it on the way down). Leaving the ramp while off the road, it flies (launch). prev:
  // the ramp it was on before this step's collisions.
  rideRamp(car, prev, dt) {
    if (car.air > 0) return;
    const shape = car.rampShape;
    if (!shape) {
      if (prev && car.rampLift > 1) this.launch(car, prev);
      car.rampLift = car.rampPitch = car.rampRoll = car.rampLeft = car.rampRight = 0;
      return;
    }
    const fx = Math.sin(car.heading);
    const fy = -Math.cos(car.heading);
    const w = (CAR_SIZE.width / 2) * car.scale;
    const l = CAR_SIZE.length * RAMP.wheelBase * car.scale;
    // Along the car, the slope runs on under a nose that is already over the top edge (the car is rigid); across
    // it, a side that is off the ramp is down on the road.
    const front = rampHeightAt(shape, car.x + fx * l, car.y + fy * l);
    const back = rampHeightAt(shape, car.x - fx * l, car.y - fy * l);
    const left = rampSurfaceAt(shape, car.x + fy * w, car.y - fx * w);
    const right = rampSurfaceAt(shape, car.x - fy * w, car.y + fx * w);
    car.rampLift = (left + right) / 2;
    car.rampPitch = Math.atan2(front - back, 2 * l);
    car.rampRoll = Math.atan2(right - left, 2 * w);
    car.rampLeft = left;
    car.rampRight = right;
    // Gravity along the slope.
    const pull = RAMP.gravity * (RAMP.height / RAMP.length) * dt;
    car.vx -= shape.sin * pull;
    car.vy += shape.cos * pull;
  }

  // Off the ramp while up off the road: it goes up at its speed along the slope times the slope (none if it went
  // off a side), from the height it was at, and gravity brings it down. Only half on the ramp at the top, one
  // side was going up and the other not: it rolls over.
  launch(car, shape) {
    const fx = shape.sin;
    const fy = -shape.cos;
    const along = (car.x - shape.x) * fx + (car.y - shape.y) * fy;
    const up = car.vx * fx + car.vy * fy;
    const offTheTop = along > shape.hl * 0.5 && up > 0;
    const vz = offTheTop ? up * (RAMP.height / RAMP.length) * RAMP.lift : 0;
    const h0 = car.rampLift;
    const air = Math.min(RAMP.maxAir, (vz + Math.sqrt(vz * vz + 2 * RAMP.gravity * h0)) / RAMP.gravity);
    const w = (CAR_SIZE.width / 2) * car.scale;
    const on = (height) => (height > 1 ? 1 : 0);
    car.air = air;
    car.airTotal = air;
    car.airStart = h0;
    car.airVz = vz;
    car.roll = car.rampRoll;
    car.rollRate = offTheTop ? (RAMP.rollShare * vz * (on(car.rampRight) - on(car.rampLeft))) / (2 * w) : 0;
    car.angularVelocity = 0;
    if (vz > 0) this.emit('jump', { x: car.x, y: car.y, player: car === this.player });
  }

  drivePolice(police, dt) {
    const car = police.model;
    car.pace = this.paceNow;
    if (car.air > 0) {
      this.fly(car, dt, police);
      police.age += dt;
      return;
    }
    const burning = police.burning > 0;
    if (police.frozen > 0) {
      car.halt();
      police.frozen -= dt;
      if (police.frozen <= 0) police.thaw();
    } else if (police.parked) {
      car.slide(dt, WRECK.friction, WRECK.spinFriction);
    } else if (police.stalled > 0) {
      car.slide(dt, BLACKOUT.coastFriction, WRECK.spinFriction);
      police.stalled -= dt;
    } else if (burning) {
      car.stepFor(police.burnSteer, dt, PHYSICS.maxStepSeconds);
    } else if (police.spinning > 0) {
      car.grip = Math.min(car.grip, SLICK.grip);
      car.stepFor(police.spinSteer, dt, PHYSICS.maxStepSeconds);
      police.spinning -= dt;
    } else if (police.scared) {
      fleePolice(police, this.player, dt, this.rng, this.world);
      car.stepFor(police.steer, dt, PHYSICS.maxStepSeconds);
    } else {
      const target = police.lured && this.decoy.active ? this.decoy.car : this.player;
      steerPolice(police, target, dt, this.rng, this.world);
      car.stepFor(police.steer, dt, PHYSICS.maxStepSeconds);
    }
    police.age += dt;
    if (burning) {
      police.burning -= dt;
      if (police.burning <= 0) this.wreckPolice(police, 'fire');
    }
  }

  collidePlayerWithWorld(running, dt) {
    const player = this.player;
    this.touchingCar = player;
    const rampBefore = player.rampShape;
    collideWithWorld(player, this.world, this.result, this.onConeTouch);
    if (!running) return;
    this.rideRamp(player, rampBefore, dt);
    if (this.result.voidShape) {
      player.startFall(this.result.voidShape);
      this.emit('fall', { x: player.x, y: player.y });
      return;
    }
    if (this.result.spikes && player.flatTime <= 0) {
      player.puncture(FLAT_TIRE.seconds, this.rng() < 0.5 ? -1 : 1);
      this.emit('flat', { x: player.x, y: player.y });
    }
    if (this.result.impact > this.playerPropImpact) this.crashPlayer('obstacle');
    else if (this.result.impact > 60) this.emit('bump', { x: player.x, y: player.y, impact: this.result.impact, player: true });
    else if (this.result.impact > CRASH.scrapeImpact) this.emit('scrape', { x: player.x, y: player.y, impact: this.result.impact });
    if (this.result.curbHit) this.emit('curb', { x: player.x, y: player.y });
  }

  collideBodies() {
    const bodies = this.bodies;
    // Insertion sort: the order barely changes between steps, so this is nearly free.
    for (let i = 1; i < bodies.length; i += 1) {
      const body = bodies[i];
      let j = i - 1;
      while (j >= 0 && bodies[j].model.x > body.model.x) {
        bodies[j + 1] = bodies[j];
        j -= 1;
      }
      bodies[j + 1] = body;
    }
    const player = this.player;
    // The largest two cars there can be: a Giant player and a Bearcat, or two Bearcats.
    const reach = (CAR_REACH * (Math.max(player.scale, BEARCAT.scale) + BEARCAT.scale)) / 2;
    for (let i = 0; i < bodies.length; i += 1) {
      const a = bodies[i];
      if (a.model.isFalling) continue;
      for (let j = i + 1; j < bodies.length; j += 1) {
        const b = bodies[j];
        if (b.model.x - a.model.x > reach) break;
        if ((player.ghost || player.air > 0) && (a.isPlayer || b.isPlayer)) continue;
        if (b.model.isFalling || Math.abs(b.model.y - a.model.y) > reach) continue;
        const ice = this.frozenAgainstPlayer(a, b);
        const prey = this.preyAgainstPlayer(a, b);
        const wreck = this.wreckAgainstPlayer(a, b);
        const { vx, vy, heading, angularVelocity } = player;
        const impact = collideCars(a.model, b.model);
        if (carContact.touched && player.crushing && (a.isPlayer || b.isPlayer)) {
          this.crush(a.isPlayer ? b : a);
        } else if (prey && carContact.touched) {
          // HUNTER: the police car is rammed off the road; the player barely slows.
          player.vx = vx * HUNTER.keep;
          player.vy = vy * HUNTER.keep;
          player.heading = heading;
          player.angularVelocity = angularVelocity;
          if (!this.hunted.includes(prey)) this.hunted.push(prey);
        } else if (ice && impact > FREEZE.shatterImpact) {
          // The ice gives way, so the player doesn't bounce off it: undo the collision's shove.
          player.vx = vx * FREEZE.shatterKeep;
          player.vy = vy * FREEZE.shatterKeep;
          player.heading = heading;
          player.angularVelocity = angularVelocity;
          this.shattering.push(ice);
        } else if (wreck && carContact.touched) {
          this.knockWreck(wreck, vx, vy, heading, angularVelocity, impact);
        } else if (impact > 0) {
          this.onCarsTouch(a, b, impact);
        }
      }
    }
    // Removed after the loop, which is still walking the list of bodies.
    while (this.shattering.length) this.shatter(this.shattering.pop());
    while (this.hunted.length) this.ram(this.hunted.pop());
  }

  // During HUNTER, any police car the player touches is prey (a parked one too), in a run still going.
  preyAgainstPlayer(a, b) {
    if (this.state !== 'running' || !this.powerUps.hunting) return null;
    const other = a.isPlayer ? b : b.isPlayer ? a : null;
    return other && other.alive ? other : null;
  }

  // A police car rammed during HUNTER: wrecked, and its bounty paid.
  ram(police) {
    if (!police.alive) return;
    const { x, y } = police.model;
    this.wreckPolice(police, 'hunted');
    this.stats.bounty += HUNTER.bounty;
    this.emit('bounty', { x, y, coins: HUNTER.bounty });
  }

  // SPEED UP! each time the run reaches a new step of RUN_PACE (not the first, at the start).
  checkPace() {
    let step = 0;
    while (step < RUN_PACE.speed.length && RUN_PACE.speed[step][0] <= this.time) step += 1;
    if (step <= this.paceStep) return;
    this.paceStep = step;
    if (step > 1) this.emit('paceUp', { pace: this.paceNow });
  }

  // The frozen police car in this pair, if the other one is the player, in a run still going.
  frozenAgainstPlayer(a, b) {
    if (this.state !== 'running') return null;
    if (a.isPlayer) return b.alive && b.frozen > 0 ? b : null;
    if (b.isPlayer) return a.alive && a.frozen > 0 ? a : null;
    return null;
  }

  // The burnt-out wreck in this pair, if the other one is the player.
  wreckAgainstPlayer(a, b) {
    const other = a.isPlayer ? b : b.isPlayer ? a : null;
    return other && !other.alive && other.state === 'wreck' && !other.model.isFalling ? other : null;
  }

  // The player never crashes into a wreck: it is knocked out of the way and the player drives on, a little
  // slower (once per wreck: a wreck pushed along in front doesn't slow the car again and again).
  knockWreck(wreck, vx, vy, heading, angularVelocity, impact) {
    const player = this.player;
    const fresh = this.time - (wreck.knockedAt ?? -Infinity) > WRECK_KNOCK.again;
    const keep = fresh ? WRECK_KNOCK.keep : 1;
    player.vx = vx * keep;
    player.vy = vy * keep;
    player.heading = heading;
    player.angularVelocity = angularVelocity;
    const car = wreck.model;
    const dx = car.x - player.x;
    const dy = car.y - player.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    car.vx += vx * WRECK_KNOCK.push + (dx / distance) * WRECK_KNOCK.shove;
    car.vy += vy * WRECK_KNOCK.push + (dy / distance) * WRECK_KNOCK.shove;
    car.angularVelocity += (Math.random() - 0.5) * WRECK_KNOCK.spin;
    if (fresh) {
      wreck.knockedAt = this.time;
      this.emit('wreckKnock', { x: car.x, y: car.y, impact });
    }
  }

  // A frozen police car smashed to bits. No wreck is left in the way and nothing explodes.
  shatter(police) {
    const { x, y } = police.model;
    police.wreck('shatter');
    const combo = this.stats.addWreck();
    this.emit('shatter', { x, y, combo, police });
    if (combo >= 2) this.emit('combo', { count: combo, x, y });
    this.removePolice(police, 'wreckGone');
  }

  // The Giant car flattens any police car it touches, and throws it clear.
  crush(police) {
    if (!police.alive) return;
    const car = police.model;
    const dx = car.x - this.player.x;
    const dy = car.y - this.player.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    car.vx += (dx / distance) * GIANT.crushFling;
    car.vy += (dy / distance) * GIANT.crushFling;
    this.emit('crush', { x: car.x, y: car.y });
    this.wreckPolice(police, 'giant');
  }

  onCarsTouch(a, b, impact) {
    if (a.isPlayer || b.isPlayer) {
      const police = a.isPlayer ? b : a;
      police.lastTouch = this.time;
      police.nearArmed = false;
      if (this.state !== 'running') return;
      if (police.alive && police.armored && police.frozen <= 0 && impact > BEARCAT.fatalImpact) {
        this.crashPlayer('bearcat');
      } else if (impact > this.playerCrashImpact) {
        if (!police.alive) this.crashPlayer('wreck');
        else this.crashPlayer(police.parked ? 'roadblock' : 'police');
        if (police.alive && impact > this.policeCarImpact) this.wreckPolice(police, 'player');
      } else if (impact > 40) {
        this.emit('bump', { x: this.player.x, y: this.player.y, impact, player: true });
      }
      return;
    }
    if (impact <= this.policeCarImpact) return;
    // A Bearcat shrugs off all but the hardest hits. Whatever hits it comes off worse.
    const hard = impact > BEARCAT.carImpact;
    if (a.alive && (!a.armored || hard)) this.wreckPolice(a, b.alive ? 'police' : 'wreck');
    if (b.alive && (!b.armored || hard)) this.wreckPolice(b, a.alive ? 'police' : 'wreck');
  }

  crashPlayer(cause) {
    if (this.state !== 'running') return;
    if (this.safeTime > 0 && cause !== 'void') return;
    const player = this.player;
    if (cause !== 'void' && player.armor > 0) {
      // Armour takes the blow: a shield is gone, and the car drives on.
      player.armor -= 1;
      this.safeTime = ARMOR.hitSafeSeconds;
      this.pinnedTime = 0;
      this.emit('shield', { x: player.x, y: player.y, left: player.armor, cause });
      return;
    }
    this.state = 'crashed';
    player.crushing = false;
    player.plowing = false;
    player.flatTime = 0;
    player.mass = COLLISION.wreckMass;
    this.crash = { cause, x: player.x, y: player.y, time: this.time };
    if (cause !== 'void') this.throwWreck(player);
    this.emit('crash', { cause, x: player.x, y: player.y });
    if (cause !== 'void') this.explosions.push({ x: player.x, y: player.y, source: this.playerBody, player: true });
  }

  // The second chance: the crash is undone. The car is put back on the nearest clear stretch of road, heading
  // along it, and police close by are blown away. Once a run. Returns whether it happened.
  // free: the first drive's practice retries (scenes/Coach.js), which leave the run's own second chance unused.
  revivePlayer({ free = false } = {}) {
    if (this.state !== 'crashed' || (this.revived && !free)) return false;
    const player = this.player;
    const spot = this.clearRoadSpot(player.x, player.y, player.heading);
    for (const police of this.police) {
      if (!police.active || Math.hypot(police.model.x - spot.x, police.model.y - spot.y) > REVIVE.clearRadius) continue;
      if (police.alive) this.wreckPolice(police, 'pulse'); // still 'crashed' here: no combo or coins for these
      else this.removePolice(police, 'wreckGone');
    }
    for (const strip of this.spikeStrips) {
      if (strip.active && Math.hypot(strip.x - spot.x, strip.y - spot.y) < REVIVE.clearRadius) this.removeSpikeStrip(strip);
    }
    player.reset(spot.x, spot.y, spot.heading);
    player.mass = this.playerMass;
    player.plowing = this.car ? this.car.plows : false;
    player.armor = this.maxArmor;
    player.launch(player.handling.topSpeed * REVIVE.speedShare);
    this.chunks.update(spot.x, spot.y);
    this.state = 'running';
    this.crash = null;
    if (!free) this.revived = true;
    this.safeTime = REVIVE.safeSeconds;
    this.pinnedTime = 0;
    this.emit('revive', { x: spot.x, y: spot.y, radius: REVIVE.clearRadius });
    return true;
  }

  // The nearest point on a road centre line with room for the car, looking along the road both ways, and the
  // heading along that road closest to the one given.
  clearRoadSpot(x, y, heading) {
    const road = nearestRoadPoint(x, y, { x: 0, y: 0, northSouth: true });
    const room = CAR_REACH * (this.car ? this.car.scale : 1);
    const along = road.northSouth ? [0, 1] : [1, 0];
    let spot = { x: road.x, y: road.y };
    for (let i = 0; i <= REVIVE.searchSteps * 2; i += 1) {
      const offset = (i % 2 === 0 ? 1 : -1) * Math.ceil(i / 2) * REVIVE.searchStep;
      const sx = road.x + along[0] * offset;
      const sy = road.y + along[1] * offset;
      if (this.world.isClear(sx, sy, room)) {
        spot = { x: sx, y: sy };
        break;
      }
    }
    // Headings: 0 = north, clockwise. Pick the direction of travel along this road nearest the old one.
    const choices = road.northSouth ? [0, Math.PI] : [Math.PI / 2, -Math.PI / 2];
    const turn = (a) => Math.abs(Math.atan2(Math.sin(a - heading), Math.cos(a - heading)));
    spot.heading = turn(choices[0]) <= turn(choices[1]) ? choices[0] : choices[1];
    return spot;
  }

  // A police car is destroyed: it becomes a burning wreck, and it explodes (which can take
  // nearby police with it). One that fell into a hole just drops out of sight, and still counts.
  wreckPolice(police, cause) {
    if (!police.alive) return;
    police.wreck(cause);
    if (cause !== 'void') this.throwWreck(police.model);
    const combo = this.state === 'running' ? this.stats.addWreck() : 0;
    this.emit('wreck', { police, cause, x: police.model.x, y: police.model.y, combo });
    if (combo >= 2) this.emit('combo', { count: combo, x: police.model.x, y: police.model.y });
    if (cause !== 'void') this.explosions.push({ x: police.model.x, y: police.model.y, source: police, player: false });
  }

  // A wreck doesn't just stop: it is shoved and spun, and slides to rest.
  throwWreck(car) {
    const angle = this.rng() * Math.PI * 2;
    car.vx += Math.cos(angle) * WRECK.kick;
    car.vy += Math.sin(angle) * WRECK.kick;
    car.angularVelocity += (this.rng() * 2 - 1) * WRECK.spinKick;
  }

  runExplosions() {
    // Each explosion can wreck nearby police, which queue their own explosions (chain reactions).
    // Every car explodes at most once, so this always ends.
    for (let i = 0; i < this.explosions.length; i += 1) {
      const blast = this.explosions[i];
      this.emit('explosion', { x: blast.x, y: blast.y, player: blast.player, police: blast.player ? null : blast.source });
      for (const police of this.police) {
        if (!police.active || police === blast.source || police.model.isFalling) continue;
        const car = police.model;
        const dx = car.x - blast.x;
        const dy = car.y - blast.y;
        const distance = Math.hypot(dx, dy);
        if (distance > EXPLOSION.radius) continue;
        if (police.alive && !police.armored && distance < EXPLOSION.chainRadius) {
          this.wreckPolice(police, 'explosion');
          continue;
        }
        const push = (EXPLOSION.push * (1 - distance / EXPLOSION.radius)) / car.mass;
        car.vx += (dx / Math.max(1, distance)) * push;
        car.vy += (dy / Math.max(1, distance)) * push;
      }
      // Not while HUNTER is on: ramming a car blows it up right beside the player, who drives on through.
      if (!blast.player && this.state === 'running' && !this.player.isFalling && !this.player.crushing && !this.powerUps.hunting) {
        const dx = this.player.x - blast.x;
        const dy = this.player.y - blast.y;
        const distance = Math.hypot(dx, dy);
        if (distance < EXPLOSION.radius && distance > 1) {
          const push = EXPLOSION.push * EXPLOSION.playerPush * (1 - distance / EXPLOSION.radius);
          this.player.vx += (dx / distance) * push;
          this.player.vy += (dy / distance) * push;
        }
      }
    }
    this.explosions.length = 0;
  }

  // The Shockwave power-up: every police car close around the player is wrecked.
  shockwave(x, y, radius) {
    this.stats.shockwaves += 1;
    for (const police of this.police) {
      if (!police.active || police.model.isFalling) continue;
      const car = police.model;
      const distance = Math.hypot(car.x - x, car.y - y);
      if (distance > radius) continue;
      if (police.alive) this.wreckPolice(police, 'pulse');
      const push = 260 / car.mass;
      car.vx += ((car.x - x) / Math.max(1, distance)) * push;
      car.vy += ((car.y - y) / Math.max(1, distance)) * push;
    }
    this.runExplosions();
  }

  // How hard a police car must hit this prop to be wrecked. Pillars are deadly; Bearcats are tough.
  obstacleLimit(police, shape) {
    if (shape && shape.item.isPillar) return PILLARS.lethalImpact;
    return police.armored ? BEARCAT.obstacleImpact : CRASH.policeObstacleImpact * fragilityAt(this.stats.time, this.pace) * this.sturdyPolice;
  }

  // ---- Spike strips, laid across roadblocks ----------------------------------------------------

  // heading: the strip lies across a car going this way (0 = across a north-south road).
  addSpikeStrip(x, y, heading) {
    const strip = this.spikeStrips.find((candidate) => !candidate.active);
    if (!strip) return false;
    strip.active = true;
    strip.x = x;
    strip.y = y;
    strip.heading = heading;
    strip.time = 0;
    strip.shape = this.world.add({
      kind: 'spikes',
      isSpikes: true,
      x,
      y,
      heading,
      collider: { type: 'box', hw: ROADBLOCK.spikeHalfLength, hl: ROADBLOCK.spikeHalfDepth },
      breakable: false,
    });
    return true;
  }

  // Is the player out of the helicopter's sight: under a gas station roof, on a bridge, or among thick trees?
  playerUnderCover() {
    const { x, y } = this.player;
    const roof = WORLD.station;
    let trees = 0;
    for (const chunk of this.chunks.active.values()) {
      if (Math.abs(chunk.data.x0 + CHUNKS.size / 2 - x) > CHUNKS.size || Math.abs(chunk.data.y0 + CHUNKS.size / 2 - y) > CHUNKS.size) continue;
      for (const item of chunk.data.items) {
        const dx = item.x - x;
        const dy = item.y - y;
        if (item.kind === 'canopy' && Math.abs(dx) < roof.roofHalfWidth && Math.abs(dy) < roof.roofHalfLength) return true;
        if (item.kind === 'bridge' && Math.abs(dx) < WORLD.margin && Math.abs(dy) < WOODS_MAP.deckLength / 2) return true;
        if (item.kind === 'tree' && dx * dx + dy * dy < HELICOPTER_COVER.treeReach ** 2) {
          trees += 1;
          if (trees >= HELICOPTER_COVER.trees) return true;
        }
      }
    }
    return false;
  }

  // The helicopter comes down: a great blast where it lands, wrecking the police close by; it counts as a wreck.
  helicopterDown(x, y) {
    for (const police of this.police) {
      if (police.alive && Math.hypot(police.model.x - x, police.model.y - y) < HELICOPTER.crashRadius) this.wreckPolice(police, 'helicopter');
    }
    const combo = this.state === 'running' ? this.stats.addWreck() : 0;
    this.emit('helicopterDown', { x, y, combo });
    if (combo >= 2) this.emit('combo', { count: combo, x, y });
  }

  removeSpikeStrip(strip) {
    if (strip.shape) this.world.remove(strip.shape);
    strip.shape = null;
    strip.active = false;
  }

  updateSpikeStrips(dt, view) {
    for (const strip of this.spikeStrips) {
      if (!strip.active) continue;
      strip.time += dt;
      const offScreen = !isOnScreen(strip.x, strip.y, view, 100);
      if (offScreen && (strip.time > ROADBLOCK.spikeSeconds || !this.chunks.contains(strip.x, strip.y))) this.removeSpikeStrip(strip);
    }
  }

  // The Freeze power-up: every police car close around the player stops dead.
  // A bomb from the airstrike: police inside the blast are wrecked (Bearcats too), others are thrown back, and the
  // player is wrecked unless Giant or a ghost (armour takes the blow first, as for any crash).
  bombLands(x, y) {
    this.emit('bomb', { x, y });
    for (const police of this.police) {
      if (!police.active || police.model.isFalling) continue;
      const car = police.model;
      const distance = Math.hypot(car.x - x, car.y - y);
      if (distance > AIRSTRIKE.pushRadius) continue;
      if (police.alive && distance < AIRSTRIKE.blastRadius) this.wreckPolice(police, 'airstrike');
      const push = (AIRSTRIKE.push * (1 - distance / AIRSTRIKE.pushRadius)) / car.mass;
      car.vx += ((car.x - x) / Math.max(1, distance)) * push;
      car.vy += ((car.y - y) / Math.max(1, distance)) * push;
    }
    const player = this.player;
    if (this.state === 'running' && !player.isFalling && !player.crushing && !player.ghost) {
      const distance = Math.hypot(player.x - x, player.y - y);
      if (distance < AIRSTRIKE.blastRadius * player.scale) this.crashPlayer('airstrike');
    }
    this.runExplosions();
  }


  // BLACKOUT: engines and lights die close by.
  stallPolice(x, y, radius, seconds) {
    for (const police of this.police) {
      if (!police.alive || police.model.isFalling || police.parked) continue;
      if (Math.hypot(police.model.x - x, police.model.y - y) <= radius) police.stall(seconds);
    }
  }

  freezePolice(x, y, radius, seconds) {
    for (const police of this.police) {
      if (!police.alive || police.model.isFalling) continue;
      if (Math.hypot(police.model.x - x, police.model.y - y) <= radius) police.freeze(seconds);
    }
  }

  // Boxed in by police (or stuck against something) for too long: busted.
  checkPinned(dt) {
    if (this.time < CRASH.pinnedGrace || this.player.speed >= CRASH.pinnedSpeed || this.player.crushing) {
      this.pinnedTime = 0;
      return;
    }
    this.pinnedTime += dt;
    if (this.pinnedTime > CRASH.pinnedSeconds) this.crashPlayer('pinned');
  }

  // A close call: a police car passes very close at speed without touching.
  checkNearMisses(dt) {
    const player = this.player;
    for (const police of this.police) {
      if (!police.alive) continue;
      police.nearCooldown -= dt;
      const car = police.model;
      const distance = Math.hypot(car.x - player.x, car.y - player.y);
      if (distance < NEAR_MISS.distance) {
        const relative = Math.hypot(car.vx - player.vx, car.vy - player.vy);
        if (relative > NEAR_MISS.minRelativeSpeed && police.nearCooldown <= 0 && this.time - police.lastTouch > 0.4) {
          police.nearArmed = true;
        }
      } else if (police.nearArmed && distance > NEAR_MISS.distance + 25) {
        police.nearArmed = false;
        police.nearCooldown = NEAR_MISS.cooldown;
        this.stats.nearMisses += 1;
        this.emit('nearMiss', { x: car.x, y: car.y, police });
      }
    }
  }

  // Police that are stuck, left behind on an unloaded chunk or burnt out leave the map (and return
  // to the pool). Those that finished falling into a hole too.
  updatePoliceLife(dt, view) {
    for (const police of this.police) {
      if (!police.active) continue;
      const car = police.model;
      if (car.isFalling) {
        if (car.fallProgress >= 1) this.removePolice(police, 'wreckGone');
        continue;
      }
      const far = !this.chunks.contains(car.x, car.y);
      if (police.alive) {
        police.stuckTime = !police.parked && police.frozen <= 0 && car.speed < POLICE.stuckSpeed ? police.stuckTime + dt : 0;
        const onScreen = isOnScreen(car.x, car.y, view, 60);
        if (police.stuckTime > POLICE.stuckSeconds) {
          if (onScreen) this.wreckPolice(police, 'stuck');
          else this.removePolice(police, 'despawn');
        } else if (far && !onScreen) {
          this.removePolice(police, 'despawn');
        }
      } else if (police.wreckTime > WRECK.lifetime || (far && !isOnScreen(car.x, car.y, view, 60))) {
        this.removePolice(police, 'wreckGone');
      }
    }
    if (this.explosions.length) this.runExplosions();
  }

  spawnPolice(x, y, heading, options) {
    let police = this.police.find((candidate) => !candidate.active);
    if (!police) {
      police = new PoliceCar(this.police.length);
      this.police.push(police);
    }
    police.spawn(x, y, heading, options);
    this.bodies.push(police);
    this.emit('spawn', { police, x, y });
    return police;
  }

  removePolice(police, reason) {
    police.release();
    const index = this.bodies.indexOf(police);
    if (index >= 0) this.bodies.splice(index, 1);
    this.emit(reason, { police });
  }

  isNearCar(x, y, distance) {
    for (const body of this.bodies) {
      if (Math.hypot(body.model.x - x, body.model.y - y) < distance) return true;
    }
    return false;
  }

  // Breakable props: knocked flying when a car touches them; back in place a while later, out of sight.
  knockCone(shape, car) {
    if (shape.item.isPillar) {
      this.powerUps.crumblePillar(this, shape.item.pillar);
      return;
    }
    if (shape.item.isDropBarrel) {
      this.helicopter.knockBarrel(this, shape.item.barrel, car);
      return;
    }
    const cone = shape.cone || this.chunks.makeBreakable(shape);
    if (!cone || cone.state !== 'standing') return;
    // A parked car hit hard and head on is a crash (PARKED_CARS); a heavy car, TITAN or a ghost goes through.
    if (PARKED_CARS.crash && car === this.player && cone.item.kind === 'civilian' && !car.plowing && !car.crushing && !car.ghost) {
      const dx = cone.x - car.x;
      const dy = cone.y - car.y;
      const closing = (car.vx * dx + car.vy * dy) / Math.max(1, Math.hypot(dx, dy));
      if (closing > this.playerPropImpact) this.crashPlayer('obstacle');
    }
    cone.state = 'flying';
    cone.timer = 0;
    if (cone.wasSolid) shape.solid = false;
    const feel = cone.wasSolid ? CONES.kinds.crushed : CONES.kinds[cone.item.kind] || CONES;
    cone.feel = feel;
    cone.z = 0;
    cone.vz = (feel.lift ?? CONES.lift) * Math.hypot(car.vx, car.vy); // thrown up: harder hits, higher
    cone.still = 0;
    cone.alpha = 1;
    const jitter = (this.rng() - 0.5) * 80;
    cone.vx = car.vx * feel.knockSpeed + jitter;
    cone.vy = car.vy * feel.knockSpeed - jitter;
    if (feel.sideKick) {
      // Shoved off to whichever side of the car's path it was on, so it clears the way.
      const speed = Math.max(1, Math.hypot(car.vx, car.vy));
      const rightX = -car.vy / speed;
      const rightY = car.vx / speed;
      const side = (cone.x - car.x) * rightX + (cone.y - car.y) * rightY < 0 ? -1 : 1;
      cone.vx += rightX * side * feel.sideKick;
      cone.vy += rightY * side * feel.sideKick;
    }
    cone.spin = (this.rng() - 0.5) * feel.spin;
    if (!car.plowing) {
      car.vx *= feel.slowdown;
      car.vy *= feel.slowdown;
    }
    this.emit('cone', { cone, x: cone.x, y: cone.y, player: car === this.player });
  }

  updateCones(dt, view) {
    for (const cone of this.cones) {
      if (cone.state === 'standing') continue;
      cone.timer += dt;
      if (cone.state === 'flying') {
        flyCone(cone, dt);
        if (cone.alpha <= 0) {
          cone.state = 'gone';
          cone.timer = 0;
        }
      } else if (cone.timer > CONES.respawnSeconds && !isOnScreen(cone.item.x, cone.item.y, view, 100)) {
        resetCone(cone);
      }
    }
  }
}

// A knocked prop in flight (CONES): gravity, a bounce on each landing, friction on the ground, then still, then
// fading. Its own numbers (cone.feel) say what it is made of.
export function flyCone(cone, dt) {
  const feel = cone.feel || CONES;
  const bounce = feel.bounce ?? CONES.bounce;
  const grip = feel.grip ?? CONES.grip;
  if (cone.z > 0 || cone.vz > 0) {
    const keep = Math.exp(-CONES.airDrag * dt);
    cone.vx *= keep;
    cone.vy *= keep;
    cone.vz -= CONES.gravity * dt;
    cone.z += cone.vz * dt;
    if (cone.z <= 0) {
      const fall = -cone.vz;
      cone.z = 0;
      cone.vz = fall * bounce > CONES.settleSpeed ? fall * bounce : 0;
      slowCone(cone, grip * fall * (1 + bounce)); // the push of the landing, times the friction
    }
  } else {
    slowCone(cone, grip * CONES.gravity * dt); // sliding or rolling to a stop
  }
  cone.x += cone.vx * dt;
  cone.y += cone.vy * dt;
  cone.angle += cone.spin * dt;
  const resting = cone.z === 0 && cone.vz === 0 && Math.hypot(cone.vx, cone.vy) < CONES.stillSpeed;
  if (resting) cone.still += dt;
  const fadeFromStill = 1 - Math.max(0, cone.still - CONES.restSeconds) / CONES.fadeSeconds;
  const fadeFromTime = (CONES.maxSeconds - cone.timer) / CONES.fadeSeconds;
  cone.alpha = Math.max(0, Math.min(1, fadeFromStill, fadeFromTime));
}

// Takes `loss` off its speed along the ground; its spin slows with it.
function slowCone(cone, loss) {
  const speed = Math.hypot(cone.vx, cone.vy);
  if (speed <= 0) return;
  const share = Math.max(0, speed - loss) / speed;
  cone.vx *= share;
  cone.vy *= share;
  cone.spin *= share;
}
