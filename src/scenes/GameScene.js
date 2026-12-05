import * as Phaser from 'phaser';
import { DEBUG } from '../config/debug.js';
import {
  WORLD,
  carById,
  ADS,
  CARS,
  FEEDBACK,
  GOALS,
  PRIZE,
  HANDOVER,
  CASH,
  HUNTER,
  GUIDE,
  MENU_CAMERA,
  TITLE_PATROL,
  LEADERBOARD,
  MISSIONS,
  applyMapPalette,
  handlingFor,
  AUDIO,
  BEARCAT,
  BODY_LEAN,
  CAR_SIZE,
  CRASH,
  DEFAULT_HANDLING_PRESET,
  DEPTH,
  DEV_PANEL,
  DISPLAY,
  EFFECTS,
  EXPLOSION,
  FLAT_TIRE,
  FREEZE,
  HANDLING_PRESETS,
  HITSTOP,
  PALETTE,
  POWERUP,
  RENDER,
  REVIVE,
  HAPTICS,
  STREET_PROPS,
  BLACKOUT,
  PHANTOM,
  TRAUMA,
  TUMBLE,
  VIEW,
  VOID,
  WRECK,
} from '../config/tuning.js';
import { CarView, isSkidding, rearWheels } from '../entities/CarView.js';
import { PlatformManager } from '../platform/PlatformManager.js';
import { vibrate } from '../utils/haptics.js';
import { CameraRig } from '../render/CameraRig.js';
import { atlasReady, ensureCarAtlas, finishCarAtlases, paintCarAtlases, releaseCarSheets } from '../render/carAtlas.js';
import { BEARCAT_LIGHTS, carPaint, carShadowPoints } from '../render/carModels.js';
import { Effects } from '../render/Effects.js';
import { MapWeather, TUMBLEWEED_BITS } from '../render/MapWeather.js';
import { PowerFx } from '../render/PowerFx.js';
import { HelicopterView } from '../render/HelicopterView.js';
import { JetView } from '../render/JetView.js';
import { createLayers, depthAt } from '../render/layers.js';
import { bakeMesh, cssColor, releaseOtherViews } from '../render/lowpoly.js';
import { buildLayout, chunkCoord, groundKindAt } from '../systems/WorldLayout.js';
import { projection } from '../render/projection.js';
import { Coach } from './Coach.js';
import { COIN_RADIUS, DIE_ROLLS, cashCoin, luckyDie } from '../render/propModels.js';
import { Scenery } from '../render/Scenery.js';
import { SirenBeams } from '../render/SirenBeams.js';
import { ChaseSimulation } from '../systems/ChaseSimulation.js';
import { HitStop } from '../systems/HitStop.js';
import { Records, Garage, coinsForRun, Maps } from '../systems/ScoreSystem.js';
import { Missions } from '../systems/Missions.js';
import { Progress, wantedAt, wantedCall } from '../systems/Progress.js';
import { Settings } from '../systems/Settings.js';
import { Tips } from '../systems/Tips.js';
import { ThreatRadar } from '../systems/ThreatRadar.js';
import { SkidMarks } from '../systems/SkidMarks.js';
import { TitlePatrol } from '../systems/TitlePatrol.js';
import { Handover } from '../ui/Handover.js';
import { degToRad, wrapAngle } from '../utils/math.js';

const screenPoint = { x: 0, y: 0 };
const ATTRACT_HEADING = degToRad(150); // a flattering three-quarter view on the title screen
const GARAGE_HEADING = 0; // choosing a car: seen from behind and above, nose up and to the right, as the garage always showed it
const WARM_UP_AFTER_FRAMES = 2; // the title is drawn first, then the warm-up starts
const WARM_UP_PROPS = 6; // prop drawings a frame
const WARM_UP_VIEWS = 4; // car views a frame

// The game world. All rules live in ChaseSimulation (pure logic); this scene draws the result,
// plays effects and sounds for the simulation's events, and runs the flow:
//   'attract' (title screen: the car waits, still, on the start ring)
//   'playing' -> 'crashed' (slow motion for a moment) -> results (GameOverScene)
// A wreck's visibility age seconds after it crashed: solid, then blinking on and off, then gone; or, stay (the
// player's own car), solid again after the blinking.
function wreckBlink(age, stay = false) {
  const left = WRECK.lifetime - age;
  if (left <= 0) return stay ? 1 : 0;
  if (left > WRECK.blinkSeconds) return 1;
  return Math.floor(left / WRECK.blinkEvery) % 2 === 0 ? 1 : 0.15;
}

export class GameScene extends Phaser.Scene {
  constructor() {
    super('GameScene');
  }

  create() {
    this.controls = this.registry.get('input');
    this.audio = this.registry.get('audio');
    this.layout = this.registry.get('layout');
    this.layers = createLayers(this);
    this.mapId = Maps.selected;
    this.showGroundColour();
    this.scenery = new Scenery(this, this.layers, Maps.current());
    this.carId = Garage.selected;
    this.sim = new ChaseSimulation({ layout: this.layout, handling: this.currentHandling() });
    this.sim.setCar(Garage.car());
    this.onHandlingChanged();

    // One shared drawing for every car's ground shadow (cleared each frame).
    this.carShadows = this.add.graphics();
    this.layers.shadows.add(this.carShadows);
    this.looks = this.makeLooks();
    this.playerView = new CarView(this, this.looks.player, this.carShadows, null, this.layers.shadows);
    // DECOY: a hologram of the player's car.
    this.decoyView = new CarView(this, this.looks.player, this.carShadows, null, this.layers.shadows);
    this.decoyView.hide();
    // Drawn as light: a glowing blue hologram over the road, not a second solid car.
    this.decoyView.sprite.setBlendMode(Phaser.BlendModes.ADD).setTint(PALETTE.decoy);
    if (this.decoyView.wheels) this.decoyView.wheels.setBlendMode(Phaser.BlendModes.ADD).setTint(PALETTE.decoy);
    this.ghostShown = false;
    this.freeViews = [];
    this.skids = new SkidMarks(this, this.layers.ground);
    this.effects = new Effects(this, this.layers);
    this.effects.setGround(Maps.current());
    this.weather = new MapWeather(this, this.layers, this.effects);
    this.powerFx = new PowerFx(this, this.layers);
    this.coach = new Coach(this, this.layers);
    this.createCrate();
    this.createCash();
    this.absorb = null; // the die sinking into the car after a pickup

    this.wheels = [
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ];
    this.hitStop = new HitStop();
    this.pendingPower = false; // a power-up press during a hit-stop waits for the action to restart
    this.radar = new ThreatRadar();
    this.beams = new SirenBeams(this, this.layers.lights);
    this.helicopterView = new HelicopterView(this, this.layers);
    this.jetView = new JetView(this, this.layers);
    this.rig = new CameraRig();
    // Police cruising round the blocks on the title (systems/TitlePatrol.js): drawing only, not in the chase.
    this.patrol = new TitlePatrol();
    this.patrolViews = [];
    this.patrolState = 'off'; // 'waiting' (for the police drawings), 'on', 'leaving' (fading as a run starts), 'off'
    this.patrolAlpha = 0;
    // The menus are camera shots of this same world (menuShot): the shot the camera is gliding towards, and where it is.
    this.shotTarget = MENU_CAMERA.shots.title;
    this.shot = { ...MENU_CAMERA.shots.title };
    // Straight on to a map just unlocked or a car just won (handOver): the sweep and TOUCH TO DRIVE.
    this.handover = new Handover({ onResults: () => this.backToResults() });
    this.waitingFor = null; // in mode 'waiting': 'first' (the first drive) or 'handover'
    this.rig.reset(this.sim.player.x, this.sim.player.y);
    this.view = { x: 0, y: 0, right: 0, bottom: 0 }; // visible screen rectangle
    this.simView = { cx: 0, cy: 0, halfW: 0, halfH: 0 };
    this.smokeClock = new Map();
    this.mode = 'attract';
    this.turntable = false; // debug inspection tool
    this.simTime = 0; // seconds of game time (for tests)
    this.crashClock = 0;
    this.finished = false;

    this.applyFraming();
    this.scale.on('resize', this.applyFraming, this);
    this.registry.events.on('changedata-handlingPreset', this.onHandlingChanged, this);
    this.registry.events.on('changedata-quality', this.applyQuality, this);
    this.applyQuality();
    const stopWatchingView = projection.onChange(() => this.onViewChanged());
    this.events.once('shutdown', () => {
      this.scale.off('resize', this.applyFraming, this);
      this.registry.events.off('changedata-handlingPreset', this.onHandlingChanged, this);
      this.registry.events.off('changedata-quality', this.applyQuality, this);
      stopWatchingView();
    });

    performance.mark && performance.mark('ccm:world-built');
    this.queueWarmUp();
    this.enterAttract();
    performance.mark && performance.mark('ccm:world');
    if (import.meta.env.MODE !== 'production' && DEBUG) import('../dev/debugHooks.js').then(({ installDebugHooks }) => installDebugHooks(this));
  }

  // A weak phone's level (AutoQuality, set in main.js): fewer particles alive at once on the lowest one.
  applyQuality() {
    const share = (this.registry.get('quality') || { effects: 1 }).effects;
    const visit = (list) => {
      for (const object of list) {
        if (object instanceof Phaser.GameObjects.Particles.ParticleEmitter) {
          if (object.fullMax === undefined) object.fullMax = object.maxAliveParticles;
          if (object.fullMax > 0) object.maxAliveParticles = Math.max(4, Math.round(object.fullMax * share));
        }
        if (object.list) visit(object.list);
      }
    };
    visit(this.children.list);
  }

  currentHandling() {
    return HANDLING_PRESETS[this.registry.get('handlingPreset')] || Progress.handling(handlingFor(Garage.car())); // presets: debug toolbar only
  }

  onHandlingChanged() {
    this.sim.player.setHandling(this.currentHandling());
  }

  // Puts the car chosen in the garage on the road. Call before a reset, which applies its size and weight.
  useSelectedCar() {
    this.sim.setCar(Garage.car());
    this.onHandlingChanged();
    if (this.carId === Garage.selected) return;
    this.oldCarId = this.carId;
    this.carId = Garage.selected;
    this.looks.player = this.playerLook();
  }

  // Moves to the map chosen on the map screen. Everything on the map is drawn again in its colours: that
  // takes a moment, so it only happens when the map really changes, between runs.
  useSelectedMap(map = Maps.current()) {
    if (map.id === this.mapId) return;
    this.mapId = map.id;
    applyMapPalette(map);
    this.effects.setGround(map);
    this.showGroundColour();
    this.sim.chunks.setLayout(buildLayout(WORLD.seed, map));
    this.scenery.reload(map);
    this.bakeCrate();
    this.bakeCash();
    this.helicopterView.redraw();
    this.jetView.redraw();
  }

  // The garage shows its car on plain road of the map's colour.
  showGroundColour() {
    document.documentElement.style.setProperty('--ground', cssColor(PALETTE.uiGround));
  }

  // Back on the title: the car and map chosen (whatever was being browsed), and the title's shot.
  onGarageClosed() {
    if (this.mode !== 'attract') return;
    this.previewMap(Maps.current());
    this.previewCar(Garage.selected);
    this.menuShot('title');
  }

  // ---- The menus as camera shots of this world (title > car > map > play) ----

  // name: 'title', 'car', 'map' or 'play'. The camera glides there (followCar); the car stands for the shot: turned to
  // show itself off for the title and its close-up, set on the road the way the run will go for the map, so START
  // simply drives off.
  menuShot(name) {
    this.shotTarget = MENU_CAMERA.shots[name] || MENU_CAMERA.shots.play;
    if (this.mode !== 'attract') return;
    const heading = name === 'map' ? this.startHeading : name === 'car' ? GARAGE_HEADING : ATTRACT_HEADING;
    if (heading === undefined) return;
    this.sim.player.heading = heading;
    ensureCarAtlas(this, `${this.carId}Body`, projection, heading);
    ensureCarAtlas(this, `${this.carId}Wheels`, projection, heading);
  }

  // Choosing a car: it is swapped on the spot in the world (only the views it is seen from are drawn now), even one
  // not owned yet. The car actually driven is still the one chosen (useSelectedCar, at the start of a run).
  previewCar(id) {
    if (this.mode !== 'attract' || id === this.carId) return;
    const old = this.carId;
    this.carId = id;
    this.applyPreviewScale();
    this.looks.player = this.playerLook(this.sim.player.heading);
    this.playerView.setLook(this.looks.player);
    if (old !== Garage.selected && old !== id) releaseCarSheets(this, old);
  }

  applyPreviewScale() {
    const scale = carById(this.carId).scale;
    Object.assign(this.sim.player, { baseScale: scale, scale, scaleTarget: scale });
  }

  // Choosing a map: the world is redrawn as that map behind the menu (a locked one too, to look at), with a quick
  // fade; the camera keeps its shot.
  previewMap(map) {
    if (this.mode !== 'attract' || map.id === this.mapId) return;
    const heading = this.sim.player.heading;
    this.useSelectedMap(map);
    this.audio.setRunTrack(map.music); // its run track starts loading while the map is looked at
    this.sim.reset(1);
    this.applyPreviewScale();
    this.sim.player.heading = heading;
    this.startPatrol();
    this.resetVisuals();
    this.cameras.main.fadeIn(MENU_CAMERA.mapFadeMs, 14, 15, 18);
  }

  // first: see ensureCarAtlas (the title only needs the car standing at ATTRACT_HEADING).
  playerLook(first = 'all') {
    const id = this.carId;
    return {
      atlasKey: ensureCarAtlas(this, `${id}Body`, projection, first),
      wheelsKey: ensureCarAtlas(this, `${id}Wheels`, projection, first),
      shadowPoints: carShadowPoints(id),
      lights: false,
    };
  }

  // A wrecked police car: the same drawing as the car, its lights off. It blinks and is gone (WRECK).
  wreckLook(name) {
    return this.lazyLook(name, { shadowPoints: carShadowPoints(name), lights: false, burnt: true });
  }

  // A look whose drawing sheet is only made when something first asks for it.
  lazyLook(atlasName, look) {
    const scene = this;
    return Object.defineProperty(look, 'atlasKey', { get: () => ensureCarAtlas(scene, atlasName), enumerable: true });
  }

  makeLooks() {
    const look = (name, lights, lightSpot) => this.lazyLook(name, { shadowPoints: carShadowPoints(name), lights, lightSpot });
    return {
      player: this.playerLook(ATTRACT_HEADING),
      police: look('police', true),
      interceptor: look('interceptor', true),
      bearcat: look('bearcat', true, BEARCAT_LIGHTS),
      policeWreck: this.wreckLook('police'),
      interceptorWreck: this.wreckLook('interceptor'),
      bearcatWreck: this.wreckLook('bearcat'),
    };
  }

  // ------------------------------------------------------------------------------------------
  // Flow
  // ------------------------------------------------------------------------------------------

  enterAttract() {
    this.coach.reset(false);
    this.game.events.emit('steer-hint', false);
    this.game.events.emit('tip', null);
    this.useSelectedCar();
    this.useSelectedMap();
    this.sim.reset(1);
    this.startHeading = this.sim.player.heading; // the way a run sets off (the map shot turns the car to it)
    this.sim.player.heading = ATTRACT_HEADING;
    this.startPatrol();
    this.mode = 'attract';
    this.shotTarget = MENU_CAMERA.shots.title;
    this.shot = { ...MENU_CAMERA.shots.title };
    this.turntable = false;
    this.resetVisuals();
    this.snapCamera();
    this.audio.quiet();
    this.audio.setMusic('menu');
  }

  // The title's police set off round the ring of roads clear on this map (none if no ring is clear). They come in
  // once their drawings are ready, so the title never waits for them.
  startPatrol() {
    this.patrol.setUp(this.sim.world);
    if (this.patrolState !== 'on') {
      this.patrolState = 'waiting';
      this.patrolAlpha = 0;
    }
    for (let i = this.patrol.cars.length; i < this.patrolViews.length; i += 1) this.patrolViews[i].hide();
  }

  updatePatrol(time, dt) {
    const state = this.patrolState;
    if (state === 'off' || (state === 'waiting' && !atlasReady(this, 'police'))) return;
    if (state === 'waiting') this.patrolState = 'on';
    const fade = dt / TITLE_PATROL.fadeSeconds;
    this.patrolAlpha = state === 'leaving' ? Math.max(0, this.patrolAlpha - fade) : Math.min(1, this.patrolAlpha + fade);
    this.patrol.update(dt);
    const gone = state === 'leaving' && this.patrolAlpha === 0;
    this.patrol.cars.forEach((car, i) => {
      if (!this.patrolViews[i]) this.patrolViews[i] = new CarView(this, this.looks.police, this.carShadows, this.layers);
      const view = this.patrolViews[i];
      if (gone) {
        view.hide();
        return;
      }
      view.setAlpha(this.patrolAlpha);
      view.update(car.model, this.view, time, dt);
    });
    if (gone) this.patrolState = 'off';
  }

  // Everything the title screen doesn't show, queued to be drawn a piece a frame once the title is up, so the game
  // reaches its title as fast as it can and a run still never waits for a drawing.
  queueWarmUp() {
    const cars = ['police', 'interceptor', 'bearcat'];
    this.warmUp = [
      ...cars.map((name) => () => ensureCarAtlas(this, name, projection, 'none')),
      () => this.helicopterView.redraw(),
      () => this.jetView.redraw(),
    ];
    this.warmUpDelay = WARM_UP_AFTER_FRAMES;
    this.viewsLeft = true; // car sheets with views still to draw (the player's first)
  }

  // One piece of the warm-up a frame; props come several at a time, they are small.
  stepWarmUp() {
    if (this.warmUpDelay > 0) {
      this.warmUpDelay -= 1;
      return;
    }
    if (this.viewsLeft) this.viewsLeft = paintCarAtlases(WARM_UP_VIEWS);
    else if (this.warmUp.length > 0) {
      this.warmUp.shift()();
      this.viewsLeft = true;
    } else this.scenery.bakeSome(WARM_UP_PROPS);
  }

  finishWarmUp() {
    while (this.warmUp.length > 0) this.warmUp.shift()();
    finishCarAtlases();
    this.viewsLeft = false;
    while (this.scenery.bakeSome(64));
  }

  // firstDrive: a new player's first run (scenes/Coach.js): the car waits on the road for the first touch, and the
  // drawing goes on in the background meanwhile, so the game starts as soon as it has loaded.
  // handover: the car waits on the road for the first touch too, after a map unlocked or a car won (handOver).
  startRun(seed = (Math.random() * 2 ** 31) >>> 0, { firstDrive = false, handover = false } = {}) {
    const fromMenus = this.mode === 'attract' && !firstDrive; // the camera glides down from the map shot as it drives off
    this.patrolState = this.patrolState === 'on' ? 'leaving' : 'off'; // the title's police fade away as the run starts
    this.shotTarget = MENU_CAMERA.shots.play;
    if (!fromMenus) this.shot = { ...MENU_CAMERA.shots.play };
    if (!firstDrive) this.finishWarmUp();
    this.useSelectedCar();
    this.useSelectedMap();
    this.sim.setPace({ hard: Settings.hardStart, policeScale: Maps.current().policeScale || 1 });
    this.sim.reset(seed);
    this.hitStop.reset();
    this.pendingPower = false;
    this.mode = firstDrive || handover ? 'waiting' : 'playing';
    this.waitingFor = firstDrive ? 'first' : handover ? 'handover' : null;
    if (!handover) this.handover.hide();
    this.turntable = false;
    this.crashClock = 0;
    this.finished = false;
    this.adRevive = false;
    this.resetVisuals();
    this.coach.reset(firstDrive, this.sim);
    if (firstDrive) {
      this.sim.spawner.cooldown = Infinity; // no police until the steering lesson is done (Coach)
      // Only the views of the car standing at the start are needed until it moves.
      ensureCarAtlas(this, `${this.carId}Body`, projection, this.sim.player.heading);
      ensureCarAtlas(this, `${this.carId}Wheels`, projection, this.sim.player.heading);
    }
    this.snapCamera();
    this.audio.setRunTrack(Maps.current().music);
    this.audio.setMusic('chase');
    if (this.mode === 'playing') PlatformManager.runStarted(); // a waiting run starts at the first touch (beginDriving)
    Missions.startRun(Maps.selected);
    this.wantedLevel = 1;
    this.prizeCalls = 0; // the Hypercar's calls made this run: halfway, then won (PRIZE)
    this.game.events.emit('run-started');
    this.game.events.emit('wanted', 1, null);
    this.game.events.emit('shields', this.sim.player.armor, this.sim.maxArmor);
    this.game.events.emit('steer-hint', firstDrive);
  }

  // The first drive's first touch: the car sets off (its views all drawn first).
  beginDriving() {
    ensureCarAtlas(this, `${this.carId}Body`);
    ensureCarAtlas(this, `${this.carId}Wheels`);
    const handover = this.waitingFor === 'handover';
    this.waitingFor = null;
    this.mode = 'playing';
    PlatformManager.runStarted();
    if (handover) {
      this.handover.leave();
      this.scene.stop('GameOverScene'); // the results it came from are done with
    } else PlatformManager.sendEvent('first_touch', { seconds_waiting: Math.round(this.simTime) });
  }

  // ---- Straight on to what was just won (HANDOVER) ----

  // target: { colour, line, head, car }. Called by the results after their moment. The camera pulls up while the sweep
  // covers the screen; under it the run is set up on the map now chosen, with the car now chosen, waiting; then the
  // sweep moves off and the camera comes down onto the car (out from a close-up of it, for a car won), and the name
  // stamps on with TOUCH TO DRIVE. The first touch drives off (beginDriving); RESULTS goes back (backToResults).
  handOver(target) {
    this.shotTarget = MENU_CAMERA.shots.map;
    this.handover.sweepIn(target.colour, () => {
      this.startRun(undefined, { handover: true });
      this.shot = { ...(target.car ? MENU_CAMERA.shots.car : MENU_CAMERA.shots.map) };
      this.snapCamera();
      this.handover.reveal(target.line, target.head, this.coach.touch ? HANDOVER.drive : HANDOVER.keysDrive);
    });
  }

  // RESULTS on the way: the world holds, the HUD goes, and the results come back (to double the coins).
  backToResults() {
    if (this.mode !== 'waiting' || this.waitingFor !== 'handover') return;
    this.audio.play('click');
    this.mode = 'held';
    this.waitingFor = null;
    this.handover.hide();
    this.game.events.emit('run-over');
    this.audio.setMusic(null); // no music on the results
    const results = this.scene.get('GameOverScene');
    if (results && results.backFromHandover) results.backFromHandover();
  }

  // During play: missions done (paid at once), and the WANTED level rising as new trouble joins.
  trackProgress() {
    for (const m of Missions.check(this.sim.stats)) {
      Garage.award(m.reward);
      this.game.events.emit('toast', `MISSION DONE! +${m.reward}`, 'power');
      PlatformManager.sendEvent('mission_complete', { kind: m.kind, target: m.target });
    }
    const level = wantedAt(this.sim.stats.time, this.sim.pace.hard);
    if (level > this.wantedLevel) {
      this.wantedLevel = level;
      // During a lesson of the first drive only the star lights: its call-out would talk over the lesson.
      const quiet = Boolean(this.coach.lesson);
      this.game.events.emit('wanted', level, quiet ? null : wantedCall(level, this.sim.pace.hard)); // the radio is the helicopter's
    }
    this.callPrize();
  }

  // The Hypercar not yet won: a call at halfway to its time, and one when this run reaches it (PRIZE). The car is
  // given when the run ends (finishRun), so the results can show it and open the garage on it.
  callPrize() {
    const prize = Garage.prize;
    if (!prize || this.coach.lesson || this.prizeCalls >= 2) return;
    const target = this.sim.pace.hard ? prize.challenge.hard : prize.challenge.normal;
    const time = this.sim.stats.time;
    if (this.prizeCalls === 0 && time >= target / 2 && time < target) {
      this.prizeCalls = 1;
      this.coach.announce({ head: PRIZE.halfway.head, body: PRIZE.halfway.body.replace('{t}', clock(target)) });
    } else if (time >= target) {
      this.prizeCalls = 2;
      this.coach.announce(PRIZE.won);
    }
  }

  get running() {
    return this.mode === 'playing';
  }

  // One second chance a run, if the player can pay for it or there is an ad to watch.
  offerReviveOrFinish() {
    // The first drive forgives its early crashes: back on the road, no coins, no ad (Coach).
    if (this.sim.state === 'crashed' && this.coach.takeFreeRetry(this.sim.stats.time) && this.sim.revivePlayer({ free: true })) {
      this.handleEvents(this.sim.events.splice(0));
      return;
    }
    // Fewer offers (REVIVE): none after a quick crash, and the ad only after a run worth it.
    const time = this.sim.stats.time;
    const adMode = time >= REVIVE.adMinSeconds ? PlatformManager.rewardedAdMode() : 'none';
    const canPay = Garage.coins >= REVIVE.cost;
    if (this.sim.revived || time < REVIVE.minRunSeconds || (!canPay && adMode === 'none')) {
      this.finishRun();
      return;
    }
    this.mode = 'offer';
    this.audio.quiet();
    this.game.events.emit('revive-offer', { cost: REVIVE.cost, canPay, adMode, cause: this.sim.crash ? this.sim.crash.cause : 'police' });
  }

  // paid: the coins were spent (otherwise an ad was watched).
  acceptRevive(paid) {
    if (this.mode !== 'offer') return;
    if (paid && !Garage.spend(REVIVE.cost)) {
      this.finishRun();
      return;
    }
    if (!paid) this.adRevive = true; // an ad was watched in this run: no offer to double the coins as well
    if (!this.sim.revivePlayer()) {
      this.finishRun();
      return;
    }
    this.handleEvents(this.sim.events.splice(0));
  }

  // After a revive: the world holds while the count runs, then the car drives on. It only runs while the game is awake,
  // so after an advert the count starts when the game is back on screen.
  stepCountdown(dt) {
    this.countdown -= dt;
    const shown = Math.max(0, Math.ceil(this.countdown));
    if (shown !== this.shownCount) {
      this.shownCount = shown;
      this.game.events.emit('countdown', shown);
      if (shown > 0) this.audio.play('click');
    }
    if (this.countdown > 0) return;
    this.mode = 'playing';
    this.pendingPower = false; // a double tap during the count doesn't fire the item
  }

  declineRevive() {
    if (this.mode === 'offer') this.finishRun();
  }

  finishRun() {
    this.finished = true;
    this.mode = 'crashed';
    this.game.events.emit('steer-hint', false);
    this.game.events.emit('tip', null);
    PlatformManager.runFailed();
    const summary = this.sim.stats.summary();
    const crashTip = this.coach.crashTip(this.sim.crash ? this.sim.crash.cause : 'police'); // before the run is counted
    const { best } = Records.submit(summary);
    const newBest = summary.time > Maps.bestTime(Maps.selected);
    const mapUnlocks = Maps.submit(summary.time);
    const nextMap = Maps.nextLocked();
    const coins = coinsForRun(summary, this.sim.pace.hard, Progress.coinBonus());
    const runNumber = Records.totals.runs; // this run's number (Records.submit above counted it)
    if (this.sim.pace.hard) {
      const score = Records.submitHard(summary.time);
      if (score !== null) PlatformManager.submitScore(LEADERBOARD.id, score);
    }
    Garage.award(coins.total);
    // Missions done in this run (already paid), then XP: the run's coins plus a share for each mission.
    const done = Missions.endRun(this.sim.stats);
    const missions = done.map((m) => ({ text: Missions.describe(m), reward: m.reward }));
    const xpBefore = { level: Progress.level, share: Progress.share };
    const levelUps = Progress.addXp(coins.total + done.length * MISSIONS.xp);
    const progress = { before: xpBefore, level: Progress.level, share: Progress.share, levelUps };
    const cause = this.sim.crash ? this.sim.crash.cause : 'police';
    PlatformManager.sendEvent('run_end', {
      seconds: Math.round(summary.time),
      cause,
      map: Maps.selected,
      first_drive: this.coach.firstDrive,
      run_number: Math.min(runNumber, 50),
      wrecks: summary.wrecks,
      revived: this.sim.revived,
      hard: this.sim.pace.hard,
      wanted: this.wantedLevel,
      missions_done: done.length,
    });
    for (const level of levelUps) PlatformManager.sendEvent('level_up', { level });
    PlatformManager.flush();
    this.audio.quiet();
    this.audio.setMusic(null); // no music on the results
    // A car won by surviving (the Hypercar): normal runs count toward its normal time, HARD START runs toward both.
    const carWon = Garage.checkChallenges(Records.best.time, Records.hardBest)[0] || null;
    const handover = this.handoverFor(carWon, mapUnlocks);
    const goal = this.nextGoal(runNumber);
    const prize = carWon ? null : this.prizeLine();
    // A natural pause: the platform decides whether an advert is due; never after a quick crash, and only every few
    // runs since the last one that really showed (ADS).
    if (PlatformManager.interstitialsShown !== this.popupsSeen) {
      this.popupsSeen = PlatformManager.interstitialsShown;
      this.runsSincePopup = 0;
    }
    if (summary.time >= ADS.minRunSeconds && !handover) { // no advert over a new map or car being handed over
      this.runsSincePopup = (this.runsSincePopup || 0) + 1;
      if (this.runsSincePopup >= ADS.popupEveryRuns) PlatformManager.showInterstitial();
    }
    // Once, after a few runs: what spoiled it? (FEEDBACK; counted as asked as soon as it is shown.)
    const askFeedback = !Tips.has('feedback') && runNumber >= FEEDBACK.afterRuns && !this.coach.firstDrive;
    if (askFeedback) Tips.mark('feedback');
    // A new player's first results point at the garage (an arrow on its button) until they have been in it.
    const garagePointer = !Tips.has('garage-visit') && runNumber <= GUIDE.garageRuns;
    const canDouble = summary.time >= ADS.doubleMinSeconds && !this.adRevive;
    const data = { summary, best, newBest, coins, mapUnlocks, nextMap, doubled: false, canDouble, cause, crashTip, missions, progress, askFeedback, runNumber, goal, carWon: carWon && carWon.name, carWonId: carWon && carWon.id, prize, garagePointer, handover };
    this.game.events.emit('run-over', data);
    this.scene.launch('GameOverScene', data);
  }

  // A car won or a map unlocked this run: chosen now (RETRY goes there too), and what the handover shows. The newest
  // map, if several opened at once; a car comes first.
  handoverFor(car, maps) {
    const map = maps && maps.length ? maps[maps.length - 1] : null;
    if (map) Maps.select(map.id);
    if (car) Garage.select(car.id);
    if (car) return { car: true, colour: HANDOVER.colours.car, line: map ? `${HANDOVER.carLine} ${map.name} UNLOCKED!` : HANDOVER.carLine, head: car.name.toUpperCase() };
    if (map) return { car: false, colour: HANDOVER.colours[map.id] || HANDOVER.colours.car, line: HANDOVER.mapLine, head: map.name };
    return null;
  }

  resetVisuals() {
    for (const police of this.sim.police) if (police.view) this.releaseView(police);
    for (const view of this.freeViews) view.hide();
    this.playerView.setLook(this.looks.player);
    this.playerView.setAlpha(1);
    this.ghostShown = false;
    this.decoyView.setLook(this.looks.player);
    this.decoyView.hide();
    if (this.oldCarId) {
      releaseCarSheets(this, this.oldCarId);
      this.oldCarId = null;
    }
    this.skids.clear();
    this.effects.clear();
    this.powerFx.clear();
    this.weather.reset(this.mode === 'playing' ? Maps.current() : null);
    this.smokeClock.clear();
    this.absorb = null;
    this.crateBody.setScale(this.crateBodyScale).setAlpha(1).setRotation(0);
    this.hideCrate();
    this.radar.clear();
    this.scenery.sync(this.sim.chunks, Infinity);
    this.cameras.main.resetFX();
  }

  // ------------------------------------------------------------------------------------------
  // Frame
  // ------------------------------------------------------------------------------------------

  update(time, delta) {
    if (this.warmUp.length > 0 || this.viewsLeft || this.scenery.toBake.length > 0) this.stepWarmUp();
    const frameMs = Math.min(delta, DISPLAY.maxFrameDeltaMs);
    const dt = frameMs / 1000;
    this.simTime += dt;
    const command = this.controls.getCommand();
    let gameDt = dt;
    const frozen = this.hitStop.update(frameMs);
    if (command.activatePowerUp) this.pendingPower = true;

    if (frozen) {
      gameDt = 0; // the action holds; camera shake and starbursts carry on
    } else if (this.mode === 'attract' || this.mode === 'offer' || this.mode === 'held') {
      // The car waits on the title screen, still; after a crash the world holds while the second chance is offered.
    } else if (this.mode === 'countdown') {
      this.stepCountdown(dt);
    } else if (this.mode === 'waiting') {
      // The first drive, or a new map or car, starts with the first touch (a key too, after a handover).
      if (command.steer !== 0 || (this.waitingFor === 'handover' && command.confirmPressed)) this.beginDriving();
    } else if (this.turntable) {
      this.spinInPlace(command.steer, dt);
    } else {
      if (this.mode === 'crashed') {
        gameDt = dt * CRASH.slowMotion;
        this.crashClock += dt;
        if (!this.finished && this.crashClock >= CRASH.gameOverDelay) this.offerReviveOrFinish();
      }
      const playing = this.mode === 'playing';
      if (playing) {
        this.coach.update(dt, command, this.sim, this.simView);
        gameDt *= this.coach.timeShare; // the first police car on screen: a moment of slow motion
        this.trackProgress();
      } else this.coach.hideMark();
      const events = this.sim.step(gameDt, { steer: playing ? command.steer : 0, activatePowerUp: playing && this.pendingPower }, this.simView);
      this.pendingPower = false;
      this.handleEvents(events);
    }

    this.scenery.sync(this.sim.chunks);
    this.followCar(dt);
    if (this.mode === 'playing' && !this.turntable) this.radar.update(this.sim, this.simView, dt);
    else this.radar.clear();
    this.beams.update(this.radar.threats, this.sim.player, time);
    this.carShadows.clear();
    this.syncCars(time, gameDt, dt);
    this.updatePatrol(time, dt);
    this.updateTiresAndFires(gameDt * 1000);
    this.updateCrate(time, dt);
    this.updateCash(time);
    this.scenery.syncCones(this.sim.cones);
    this.scenery.syncPillars(this.sim.powerUps.pillars);
    this.scenery.syncSpikes(this.sim.spikeStrips);
    this.helicopterView.update(this.sim.helicopter, time);
    this.smokeFallingHelicopter(gameDt);
    this.jetView.update(this.sim.airstrike, time);
    this.effects.syncPatches(this.sim.powerUps.patches);
    this.drawPowerExtras(time, dt);
    if (this.sim.player.crushing) this.rig.trauma = Math.max(this.rig.trauma, TRAUMA.giantRumble);
    this.scenery.cull(this.view);
    this.effects.update(gameDt);
    this.weather.update(this.sim, gameDt, this.mode === 'playing' && !this.turntable);
    this.updateAudio(dt);
  }

  handleEvents(events) {
    const player = this.sim.player;
    for (const e of events) {
      this.coach.onEvent(e);
      Missions.onEvent(e);
      switch (e.type) {
        case 'spawn':
          this.acquireView(e.police, this.lookFor(e.police));
          break;
        case 'wreck':
          if (e.cause === 'void') this.intoHole(e.police.model);
          if (e.police.view && e.cause !== 'void') {
            e.police.view.setLook(this.wreckLookFor(e.police));
            e.police.view.startTumble();
          }
          break;
        case 'fall':
          this.intoHole(player);
          this.audio.play('bump', 0.6);
          this.rig.addTrauma(TRAUMA.fall);
          break;
        case 'explosion': {
          const distance = Math.hypot(e.x - player.x, e.y - player.y);
          this.effects.explosion(e.x, e.y, e.player, carPaint(e.player ? this.carId : this.modelOf(e.police)));
          if (!e.player && distance < HITSTOP.wreckRange) this.punch(HITSTOP.wreckMs);
          this.audio.play('carCrash', 1 - distance / AUDIO.explosionRange);
          if (!e.player && distance < EXPLOSION.shakeDistance) this.rig.addTrauma(TRAUMA.explosion * (1 - distance / EXPLOSION.shakeDistance));
          break;
        }
        case 'crash':
          this.mode = 'crashed';
          if (e.cause === 'void') {
            // Already out of sight: no wreck, no bang, and a shorter wait for the results.
            this.crashClock = CRASH.gameOverDelay - VOID.resultsDelay;
            this.effects.holeDust(e.x, e.y);
            this.rig.addTrauma(TRAUMA.fall);
          } else {
            this.playerView.startTumble();
            this.hitStop.trigger(HITSTOP.crashMs);
            vibrate(HAPTICS.crash);
            this.audio.play('carCrash');
            this.rig.addTrauma(TRAUMA.crash);
          }
          this.controls.releaseHeld();
          this.game.events.emit('run-crashed', e.cause);
          break;
        case 'shield':
          this.toast(e.left > 0 ? `ARMOR HIT! ${e.left} LEFT` : 'LAST SHIELD GONE!', 'combo');
          this.effects.impact(e.x, e.y, EFFECTS.burstScrape);
          this.rig.addTrauma(TRAUMA.flat);
          this.punch(HITSTOP.bumpMs);
          this.audio.play('bump');
          vibrate(HAPTICS.shield);
          this.game.events.emit('shields', e.left, this.sim.maxArmor);
          break;
        case 'airstrike':
          this.toast('AIRSTRIKE!', 'near');
          break;
        case 'bombWhistle':
          this.audio.play('jet_bomb_falling', 1 - Math.hypot(e.x - player.x, e.y - player.y) / AUDIO.explosionRange);
          break;
        case 'bomb': {
          const distance = Math.hypot(e.x - player.x, e.y - player.y);
          this.effects.explosion(e.x, e.y, true, PALETTE.bomb);
          this.audio.play('carCrash', 1 - distance / AUDIO.explosionRange);
          if (distance < EXPLOSION.shakeDistance) this.rig.addTrauma(TRAUMA.explosion * (1 - distance / EXPLOSION.shakeDistance));
          break;
        }
        case 'decoyGone':
          this.effects.softPop(e.x, e.y);
          break;
        case 'spinOut':
          this.effects.smokePuff(e.x, e.y, 6);
          break;
        case 'revive':
          // Back on the road, held still for 3, 2, 1, GO (stepCountdown).
          this.mode = 'countdown';
          this.countdown = REVIVE.countdownSeconds;
          this.shownCount = null;
          this.crashClock = 0;
          this.hitStop.reset();
          this.playerView.setLook(this.looks.player);
          this.effects.shockwave(e.x, e.y, e.radius, REVIVE.ringSeconds);
          this.audio.play('shockwave');
          this.audio.setMusic('chase');
          this.game.events.emit('run-resumed');
          this.game.events.emit('shields', this.sim.player.armor, this.sim.maxArmor);
          break;
        case 'despawn':
        case 'wreckGone':
          if (e.police.view) this.releaseView(e.police);
          break;
        case 'combo':
          this.toast(comboText(e.count), 'combo');
          this.punch(HITSTOP.comboMs);
          break;
        case 'nearMiss':
          this.toast('CLOSE CALL!', 'near');
          this.rig.addTrauma(TRAUMA.nearMiss);
          break;
        case 'flat':
          this.toast('FLAT TIRE!', 'combo');
          this.effects.impact(e.x, e.y, EFFECTS.burstScrape);
          this.rig.addTrauma(TRAUMA.flat);
          this.punch(HITSTOP.bumpMs);
          this.audio.play('bump', 0.7);
          break;
        case 'helicopter':
          this.toast('POLICE CHOPPER!', 'near');
          this.audio.play('police_radio');
          break;
        case 'dropLand': {
          const distance = Math.hypot(e.x - player.x, e.y - player.y);
          const close = 1 - distance / AUDIO.explosionRange;
          this.effects.smokePuff(e.x, e.y, 2);
          this.effects.groundRing(e.x, e.y, EFFECTS.ringRadius * 0.6);
          if (e.kind === 'spikes') this.effects.sparksAt(e.x, e.y, 6);
          if (e.kind !== 'spikes') this.audio.play('bump', close * 0.8); // spikes: silent until their own sound comes
          if (distance < EXPLOSION.shakeDistance) this.rig.addTrauma(TRAUMA.dropLand * (1 - distance / EXPLOSION.shakeDistance));
          break;
        }
        case 'barrelHit':
          this.effects.bitsBurst(e.x, e.y, [PALETTE.trafficBarrel, PALETTE.trafficBand], 8);
          this.playPropSound('barrel', e.player ? 0.9 : 0.5);
          if (e.player) {
            this.playerView.bump(90);
            this.rig.addTrauma(TRAUMA.knock);
          }
          break;
        case 'helicopterLeaves':
          this.toast(e.reason === 'fuel' ? 'CHOPPER OUT OF FUEL' : 'LOST THE CHOPPER!', e.reason === 'fuel' ? 'near' : 'combo');
          break;
        case 'helicopterHit':
          this.toast('CHOPPER HIT!', 'combo');
          this.effects.sparksAt(e.x, e.y, 14);
          this.audio.play('bump', 0.8);
          break;
        case 'helicopterDown': {
          const distance = Math.hypot(e.x - player.x, e.y - player.y);
          this.effects.explosion(e.x, e.y, true, PALETTE.heliBody);
          this.audio.play('carCrash', 1 - distance / AUDIO.explosionRange);
          this.punch(HITSTOP.wreckMs);
          if (distance < EXPLOSION.shakeDistance) this.rig.addTrauma(TRAUMA.explosion * (1 - distance / EXPLOSION.shakeDistance));
          this.toast('CHOPPER DOWN!', 'combo');
          break;
        }
        case 'cash':
          this.effects.softPop(e.x, e.y, PALETTE.coinFace);
          this.audio.play('click', 0.35); // a stand-in until a coin sound of its own comes
          break;
        case 'bounty':
          this.toast(`BOUNTY +${e.coins}`, 'combo');
          break;
        case 'paceUp':
          this.toast('SPEED UP!', 'near');
          break;
        case 'crateGone':
          this.effects.softPop(e.x, e.y, PALETTE.crateGlow);
          break;
        case 'pickup':
          this.startAbsorb(e);
          this.game.events.emit('power-ready', POWERUP.names[e.kind]);
          break;
        case 'power':
          this.onPowerUsed(e);
          break;
        case 'shatter':
          this.effects.shatter(e.x, e.y, carPaint(this.modelOf(e.police)));
          this.toast('SMASHED!', 'combo');
          this.rig.addTrauma(TRAUMA.shatter);
          this.punch(HITSTOP.smashMs);
          this.audio.play('freeze_shatter');
          break;
        case 'crush':
          this.rig.addTrauma(TRAUMA.crush);
          this.punch(HITSTOP.crushMs);
          break;
        case 'ignite':
          this.effects.ignite(e.x, e.y);
          this.rig.addTrauma(TRAUMA.ignite); // silent until its own sound comes
          break;
        case 'pillarCrumble':
          this.effects.pillarDust(e.x, e.y);
          break;
        case 'pulse':
          this.effects.kaboom(e.x, e.y, e.radius, POWERUP.pulseSeconds);
          this.rig.addTrauma(TRAUMA.pulse);
          break;
        case 'bump':
          if (e.player) this.playerView.bump(e.impact);
          this.audio.play('bump', e.impact / 250);
          this.rig.addTrauma(TRAUMA.bump);
          this.effects.impact(e.x, e.y, EFFECTS.burstBump);
          this.punch(HITSTOP.bumpMs);
          break;
        case 'scrape':
          this.rig.addTrauma(TRAUMA.scrape);
          this.effects.impact(e.x, e.y, EFFECTS.burstScrape);
          this.punch(HITSTOP.scrapeMs);
          break;
        case 'wreckKnock':
          this.audio.play('bump', 0.7);
          this.effects.impact(e.x, e.y, EFFECTS.burstSmash);
          this.playerView.bump(120);
          this.rig.addTrauma(TRAUMA.knock);
          break;
        case 'curb':
          this.playerView.bump(BODY_LEAN.hopFullImpact * 0.45);
          this.audio.play('bump', 0.3);
          this.rig.addTrauma(TRAUMA.curb);
          break;
        case 'cone':
          if (e.cone.item.kind === 'civilian' || e.cone.wasSolid) this.onParkedCarHit(e);
          else {
            this.playPropSound(e.cone.item.kind, 0.8);
            if (e.player) this.rig.addTrauma(TRAUMA.knock);
            this.onStreetPieceHit(e.cone.item.kind, e.x, e.y);
          }
          break;
        case 'jump':
          if (e.player) this.audio.play('bump', 0.4);
          break;
        case 'land':
          this.effects.landing(e.x, e.y);
          if (e.player) {
            // The harder it comes down, the harder the suspension takes it.
            this.playerView.bump(Math.min(260, 60 + (e.impact || 0) * 0.9));
            this.audio.play('bump', 0.7);
            this.rig.addTrauma(TRAUMA.knock);
          }
          break;
        default:
          break;
      }
    }
  }

  // On a new player's early results, one thing to aim for next, taking turns (GOALS): a map to unlock, a car to buy,
  // the Hypercar challenge. Null when there is nothing to say or the player is past their early runs.
  nextGoal(runNumber) {
    if (runNumber < GOALS.firstRun || runNumber > GOALS.lastRun) return null;
    const goals = [];
    const nextMap = Maps.nextLocked();
    if (nextMap) goals.push(`NEXT: ${nextMap.needed} MORE ${nextMap.needed === 1 ? 'STAR UNLOCKS' : 'STARS UNLOCK'} ${nextMap.map.name}`);
    const nextCar = CARS.filter((car) => !Garage.owns(car.id) && !car.challenge).sort((a, b) => a.price - b.price)[0];
    if (nextCar) {
      const short = nextCar.price - Garage.coins;
      goals.push(short > 0 ? `NEXT: ${short.toLocaleString('en-US')} MORE COINS FOR THE ${nextCar.name.toUpperCase()}` : `YOU CAN BUY THE ${nextCar.name.toUpperCase()} IN THE GARAGE!`);
    }
    return goals.length ? goals[runNumber % goals.length] : null; // the Hypercar has its own line (prizeLine)
  }

  // On every results screen until it is won: what the Hypercar takes, in the mode just played, and the best so far.
  prizeLine() {
    const prize = Garage.prize;
    if (!prize) return null;
    const hard = this.sim.pace.hard;
    const text = hard ? PRIZE.resultsHard : PRIZE.results;
    return text.replace('{t}', clock(hard ? prize.challenge.hard : prize.challenge.normal)).replace('{b}', clock(hard ? Records.hardBest : Records.best.time));
  }

  // The sound of a knock-over thing being hit, if it has one (AUDIO.propSounds).
  playPropSound(kind, volume) {
    const sound = AUDIO.propSounds[kind];
    if (sound) this.audio.play(sound, volume);
  }

  // A car going over the edge: into a river it splashes; into a hole the road crumbles behind it.
  intoHole(car) {
    if (car.fallShape && car.fallShape.item.water) this.effects.splash(car.x, car.y);
    else this.crumbleBehind(car);
  }

  // A car going over the edge of a hole: the road crumbles, and dust is left at the edge behind it.
  crumbleBehind(car) {
    const speed = Math.max(1, car.speed);
    const back = CAR_SIZE.length * 0.6;
    this.effects.holeCrumble(car.x, car.y, car.x - (car.vx / speed) * back, car.y - (car.vy / speed) * back);
  }

  onParkedCarHit(e) {
    this.audio.play('bump', e.player ? 0.8 : 0.4);
    this.effects.impact(e.x, e.y, EFFECTS.burstSmash);
    if (!e.player) return;
    this.rig.addTrauma(TRAUMA.smash);
    // A Giant car goes through everything: stopping for each thing would turn it into a stutter.
    if (!this.sim.player.crushing) this.punch(HITSTOP.smashMs);
  }

  onPowerUsed(e) {
    if (e.kind !== 'shockwave') this.toast(`${POWERUP.names[e.kind]}!`, 'power');
    for (const sound of POWERUP.sounds[e.kind]) this.audio.play(sound);
    if (e.kind === 'hunter') {
      this.effects.shockwave(e.x, e.y, HUNTER.reach * 0.35, 0.5, PALETTE.scared);
      this.rig.addTrauma(TRAUMA.pulse);
    } else if (e.kind === 'giant') {
      this.effects.titanStomp(e.x, e.y);
      this.rig.addTrauma(TRAUMA.giant);
    } else if (e.kind === 'freeze') {
      this.effects.freezeBlast(e.x, e.y);
      this.effects.iceField(e.x, e.y, FREEZE.radius, FREEZE.seconds);
      this.rig.addTrauma(TRAUMA.freeze);
    } else if (e.kind === 'pillars') {
      for (const pillar of this.sim.powerUps.pillars) {
        if (pillar.active && pillar.state === 'up' && pillar.time === 0) this.effects.pillarBurst(pillar.x, pillar.y);
      }
      this.rig.addTrauma(TRAUMA.pillars);
    } else if (e.kind === 'turbo') {
      this.effects.softPop(e.x, e.y, 0x4fb4ff);
      this.rig.addTrauma(TRAUMA.pulse * 0.6);
    } else if (e.kind === 'decoy' || e.kind === 'phantom') {
      this.effects.softPop(e.x, e.y);
    } else if (e.kind === 'blackout') {
      this.effects.empBlast(e.x, e.y, BLACKOUT.radius);
      this.rig.addTrauma(TRAUMA.pulse);
    }
  }

  // Suburbs street furniture knocked flying: the hydrant bursts, the rest scatter bits.
  onStreetPieceHit(kind, x, y) {
    if (kind === 'hydrant') this.effects.hydrantBurst(x, y, STREET_PROPS.sprayFor);
    else if (kind === 'bush') this.effects.bitsBurst(x, y, [PALETTE.hedge, 0x6fb046, 0x3d7429], 12);
    else if (kind === 'trashcan') this.effects.bitsBurst(x, y, [0xe8e4da, 0xb8b2a6, PALETTE.trashcan], 10);
    else if (kind === 'mailbox') this.effects.bitsBurst(x, y, [0xffffff, 0xf2eee4], 8);
    else if (kind === 'fence') this.effects.bitsBurst(x, y, [PALETTE.fence], 8);
    else if (kind === 'snowman') {
      this.effects.bitsBurst(x, y, [PALETTE.snow, 0xdde7f0, PALETTE.carrot], 14);
      this.effects.dustRing(x, y, 22, 6);
    } else if (kind === 'tumbleweed') this.effects.bitsBurst(x, y, TUMBLEWEED_BITS, 14);
    else if (kind === 'barrel') this.effects.bitsBurst(x, y, [PALETTE.barrel, PALETTE.barrelBand], 8);
  }

  // Every frame: SCORCHER's fire, TURBO's afterburner and SLICK's oil (PowerFx), PHANTOM's see-through car,
  // BLACKOUT's sparks on dead police, and the DECOY's hologram.
  drawPowerExtras(time, dt) {
    const player = this.sim.player;
    const live = this.mode === 'playing';
    this.powerFx.update(this.sim, time, dt, live);
    if (player.ghost) {
      this.ghostShown = true;
      this.playerView.setAlpha(PHANTOM.alpha + 0.12 * Math.sin(time / 70));
    } else if (this.ghostShown) {
      this.ghostShown = false;
      this.playerView.setAlpha(1);
    }
    for (const police of this.sim.police) {
      if (!police.view) continue;
      const dark = police.alive && police.stalled > 0;
      police.view.setDark(dark);
      // HUNTER: fleeing police flash blue, then white as it runs out.
      const hunter = this.sim.powerUps;
      const ending = hunter.hunterTime < HUNTER.flashSeconds && Math.floor(time / 130) % 2 === 0;
      police.view.setScared(police.alive && police.scared, ending);
      if (dark && police.view.sprite.visible && Math.random() < 0.18) this.effects.sparksAt(police.model.x, police.model.y, 2);
    }
    const decoy = this.sim.decoy;
    if (decoy.active) {
      this.decoyView.update(decoy.car, this.view, time, dt);
      this.decoyView.setAlpha(0.75 + 0.2 * Math.sin(time / 45));
    } else if (this.decoyView.sprite.visible) {
      this.decoyView.hide();
    }
  }

  // Debug toolbar: brings on one of the tactical units at once.
  summon(kind) {
    if (this.mode !== 'playing') return;
    const { sim, simView } = this;
    if (kind === 'helicopter') {
      if (!sim.helicopter.active) sim.helicopter.arrive(sim);
      sim.helicopter.nextDrop = 0.5;
    } else if (kind === 'roadblock') {
      sim.spawner.tryRoadblock(sim, simView);
    } else if (kind === 'bearcat') {
      const p = sim.player;
      const speed = Math.max(1, p.speed);
      sim.spawnPolice(p.x + (p.vx / speed) * 800, p.y + (p.vy / speed) * 800, Math.atan2(-p.vx, p.vy), {
        role: 'bearcat',
        speedFactor: BEARCAT.speedShare * 1.05,
        turnDeg: BEARCAT.turnDeg,
        aimSide: 0,
        launchShare: 1,
      });
    }
    // Sound, toasts and drawings for whatever just appeared; the next step clears the list.
    this.handleEvents(sim.events.splice(0));
  }

  // Debug toolbar: puts an item straight into the player's hands.
  givePower(kind) {
    if (this.mode !== 'playing') return;
    this.sim.powerUps.give(kind);
    this.game.events.emit('power-ready', POWERUP.names[kind]);
  }

  modelOf(police) {
    if (police.armored) return 'bearcat';
    return police.role === 'interceptor' ? 'interceptor' : 'police';
  }

  lookFor(police) {
    return this.looks[this.modelOf(police)];
  }

  wreckLookFor(police) {
    return this.looks[`${this.modelOf(police)}Wreck`];
  }

  // Freezes the action for a moment. Only in play: a crash has its own slow motion.
  punch(ms) {
    if (this.mode === 'playing') this.hitStop.trigger(ms);
  }

  // Dark smoke pouring from a helicopter knocked out of the sky, all the way down.
  smokeFallingHelicopter(dt) {
    const heli = this.sim.helicopter;
    if (!heli.active || heli.state !== 'falling') return;
    this.heliSmokeClock = (this.heliSmokeClock || 0) - dt;
    if (this.heliSmokeClock > 0) return;
    this.heliSmokeClock = 0.05;
    this.effects.smokePuff(heli.x, heli.y, heli.z, true);
  }

  toast(text, kind) {
    this.game.events.emit('toast', text, kind);
  }

  acquireView(police, look) {
    const view = this.freeViews.pop() || new CarView(this, look, this.carShadows, this.layers);
    view.setLook(look);
    view.setAlpha(1);
    police.view = view;
  }

  releaseView(police) {
    police.view.hide();
    this.freeViews.push(police.view);
    police.view = null;
  }

  syncCars(time, gameDt, realDt) {
    // The player's crash plays out during the slow motion, so it runs on real time.
    // The player's crash: the car blinks like a police wreck, but stays (not when it fell into a hole).
    if (this.sim.state === 'crashed' && !this.sim.player.isFalling) {
      this.playerGone = (this.playerGone || 0) + realDt;
      this.playerView.setAlpha(wreckBlink(this.playerGone, true));
    } else if (this.playerGone) {
      this.playerGone = 0;
      this.playerView.setAlpha(1);
    }
    this.playerView.update(this.sim.player, this.view, time, realDt * TUMBLE.playerTimeScale);
    for (const police of this.sim.police) {
      if (!police.active || !police.view) continue;
      police.view.setFrozen(police.alive && police.frozen > 0);
      if (police.state === 'wreck') police.view.setAlpha(wreckBlink(police.wreckTime));
      police.view.update(police.model, this.view, time, gameDt);
    }
  }

  // Skid marks and tire smoke for every sliding car on screen; smoke from police cars on fire.
  updateTiresAndFires(ms) {
    const driving = this.mode !== 'attract' && !this.turntable;
    if (driving && this.mode === 'playing') {
      this.tires(0, this.sim.player, ms);
      this.flatTireSmoke(this.sim.player, ms);
    } else {
      this.skids.addPoint(0, 0, 0, false);
      this.skids.addPoint(1, 0, 0, false);
    }
    for (const police of this.sim.police) {
      if (!police.view) continue;
      const onScreen = police.view.sprite.visible;
      if (police.alive && onScreen) {
        this.tires((police.id + 1) * 2, police.model, ms);
        if (police.burning > 0) this.burn(police.id, police.model, 0, ms, true);
      }
    }
    this.skids.update(ms);
  }

  // The flat corner throws out smoke and sparks whatever the car is doing.
  flatTireSmoke(model, ms) {
    if (model.flatTime <= 0) return;
    const clock = (this.smokeClock.get('flat') || 0) + ms;
    if (clock < FLAT_TIRE.smokeEveryMs) {
      this.smokeClock.set('flat', clock);
      return;
    }
    this.smokeClock.set('flat', 0);
    rearWheels(model, this.wheels);
    const wheel = this.wheels[model.flatSide < 0 ? 0 : 1];
    this.effects.smokePuff(wheel.x, wheel.y);
    if (model.flatness > 0.5) this.effects.rimSparks(wheel.x, wheel.y);
  }

  tires(track, model, ms) {
    const skidding = isSkidding(model);
    rearWheels(model, this.wheels);
    const flat = model.flatness > 0;
    this.skids.addPoint(track, this.wheels[0].x, this.wheels[0].y, skidding || (flat && model.flatSide < 0));
    this.skids.addPoint(track + 1, this.wheels[1].x, this.wheels[1].y, skidding || (flat && model.flatSide > 0));
    if (!skidding) return;
    const clock = (this.smokeClock.get(track) || 0) + ms;
    if (clock >= EFFECTS.smokeEveryMs) {
      for (const wheel of this.wheels) {
        this.effects.tireDust(wheel.x, wheel.y);
        // Grains of whatever it is on: sand, mud, snow, ice chips, grass or grit (DRIFT_SPRAY).
        this.effects.driftSpray(wheel.x, wheel.y, this.groundKind(wheel.x, wheel.y, model.surface), model.vx, model.vy);
      }
      this.smokeClock.set(track, 0);
    } else {
      this.smokeClock.set(track, clock);
    }
  }

  // What the ground at (x, y) is made of, for a drifting tire's spray (groundKindAt).
  groundKind(x, y, surface) {
    const entry = this.sim.chunks.active.get(`${chunkCoord(x)},${chunkCoord(y)}`);
    return groundKindAt(entry ? entry.data : null, this.effects.ground || Maps.current(), x, y, surface);
  }

  // onFire: a police car still driving while it burns (SCORCHER), whose flames PowerFx draws.
  burn(id, model, age, ms, onFire = false) {
    const key = `w${id}`;
    const clock = (this.smokeClock.get(key) || 0) + ms;
    if (clock < EFFECTS.wreckSmokeEveryMs) {
      this.smokeClock.set(key, clock);
      return;
    }
    this.smokeClock.set(key, 0);
    this.effects.smokePuff(model.x, model.y, 22, true);
    if (age < 3.5 && !onFire) this.effects.flame(model.x, model.y);
  }

  // ------------------------------------------------------------------------------------------
  // The lucky die
  // ------------------------------------------------------------------------------------------

  createCrate() {
    this.dieDrawings = [];
    this.dieRoll = -1;
    this.crateGlow = this.add.image(0, 0, 'fx-glow').setTint(PALETTE.crateGlow).setBlendMode(Phaser.BlendModes.ADD).setDepth(DEPTH.shadows + 1);
    this.crateShadow = this.add.image(0, 0, '__DEFAULT').setAlpha(RENDER.shadowAlpha).setDepth(DEPTH.shadows);
    this.crateBody = this.add.image(0, 0, '__DEFAULT');
    this.bakeCrate();
    this.bakeCash();
    this.hideCrate();
  }

  bakeCrate() {
    // `fixed:` drawings do not depend on the map: a map change deletes the `prop:` ones, and the die (drawn once, here)
    // would be left showing a deleted texture, failing every frame it is on screen.
    this.dieDrawings = DIE_ROLLS.map((_, roll) => bakeMesh(this, `fixed:die:${roll}:${projection.key}`, luckyDie(roll), 0, projection, 'body'));
    const shadow = bakeMesh(this, `fixed:die:${projection.key}:shadow`, luckyDie(0), 0, projection, 'shadow');
    this.crateBodyScale = 1 / this.dieDrawings[0].scale;
    this.crateShadowScale = 1 / shadow.scale;
    this.showDieRoll(0);
    this.crateBody.setScale(this.crateBodyScale);
    this.crateShadow.setTexture(shadow.key).setOrigin(shadow.originX, shadow.originY).setScale(this.crateShadowScale);
  }

  showDieRoll(roll) {
    if (roll === this.dieRoll) return;
    this.dieRoll = roll;
    const drawing = this.dieDrawings[roll];
    this.crateBody.setTexture(drawing.key).setOrigin(drawing.originX, drawing.originY);
  }

  hideCrate() {
    for (const image of [this.crateGlow, this.crateShadow, this.crateBody]) image.setVisible(false);
  }

  // It catches the car: from here it is only a drawing, closing in on the car and sinking into it.
  startAbsorb(e) {
    const player = this.sim.player;
    projection.toScreen(e.x, e.y, 0, screenPoint);
    const x = screenPoint.x;
    const y = screenPoint.y;
    projection.toScreen(player.x, player.y, 0, screenPoint);
    this.absorb = { t: 0, offsetX: x - screenPoint.x, offsetY: y - screenPoint.y };
  }

  updateAbsorb(dt) {
    const absorb = this.absorb;
    absorb.t += dt / POWERUP.absorbSeconds;
    if (absorb.t >= 1 || this.mode !== 'playing') {
      this.absorb = null;
      this.crateBody.setScale(this.crateBodyScale).setAlpha(1).setRotation(0);
      this.hideCrate();
      return;
    }
    const player = this.sim.player;
    const left = (1 - absorb.t) * (1 - absorb.t);
    projection.toScreen(player.x, player.y, 0, screenPoint);
    this.crateShadow.setVisible(false);
    this.crateGlow.setVisible(false);
    this.crateBody
      .setVisible(true)
      .setPosition(screenPoint.x + absorb.offsetX * left, screenPoint.y + absorb.offsetY * left - 14 * projection.lift)
      .setScale(this.crateBodyScale * (0.2 + 0.8 * left))
      .setAlpha(0.35 + 0.65 * left)
      .setRotation(0)
      .setDepth(depthAt(player.x, player.y) + 1);
  }

  updateCrate(time, dt) {
    const crate = this.sim.powerUps.crate;
    if (this.absorb) {
      this.updateAbsorb(dt);
      return;
    }
    if (!crate.active || this.mode === 'attract') {
      this.hideCrate();
      return;
    }
    projection.toScreen(crate.x, crate.y, 0, screenPoint);
    // It bounces after the car: high arcs, squashing as it lands and stretching as it leaves the road,
    // showing a new face each bounce.
    const beat = time / POWERUP.hopMs;
    const t = beat - Math.floor(beat);
    const air = 4 * t * (1 - t); // 0 on the road, 1 at the top
    const landing = Math.max(0, 1 - air * 3.5);
    const pulse = 0.5 + 0.5 * Math.sin(time / 180);
    this.showDieRoll(Math.floor(beat) % DIE_ROLLS.length);
    this.crateGlow.setVisible(true).setPosition(screenPoint.x, screenPoint.y).setScale(2.2 + pulse * 0.5, (2.2 + pulse * 0.5) * projection.squash).setAlpha(0.45 + pulse * 0.25);
    this.crateShadow.setVisible(true).setPosition(screenPoint.x, screenPoint.y).setScale(this.crateShadowScale * (1 - 0.35 * air));
    this.crateBody
      .setVisible(true)
      .setPosition(screenPoint.x, screenPoint.y - air * POWERUP.hopHeight * projection.lift)
      .setScale(this.crateBodyScale * (1 + 0.2 * landing), this.crateBodyScale * (1 - 0.28 * landing + 0.08 * air))
      .setRotation(Math.sin(t * Math.PI * 2) * 0.16)
      .setDepth(depthAt(crate.x, crate.y));
  }

  // ------------------------------------------------------------------------------------------
  // Cash on the road (CASH): spinning gold coins, a pool of images
  // ------------------------------------------------------------------------------------------

  createCash() {
    this.coinImages = Array.from({ length: CASH.pool }, () => ({
      body: this.add.image(0, 0, '__DEFAULT').setVisible(false),
      shadow: this.add.image(0, 0, '__DEFAULT').setAlpha(RENDER.shadowAlpha * 0.7).setDepth(DEPTH.shadows).setVisible(false),
    }));
    this.bakeCash();
  }

  // Eight turns of the coin over half a turn (it looks the same from either side). `fixed:` drawings: a map change keeps them.
  bakeCash() {
    if (!this.coinImages) return;
    this.coinFrames = Array.from({ length: 8 }, (_, i) => bakeMesh(this, `fixed:coin:${i}:${projection.key}`, cashCoin(), (i * Math.PI) / 8, projection, 'body'));
    this.coinShadow = bakeMesh(this, `fixed:coin:${projection.key}:shadow`, cashCoin(), Math.PI / 4, projection, 'shadow');
    for (const image of this.coinImages) image.shadow.setTexture(this.coinShadow.key).setOrigin(this.coinShadow.originX, this.coinShadow.originY).setScale(1 / this.coinShadow.scale);
  }

  updateCash(time) {
    const coins = this.sim.cash.coins;
    const show = this.mode !== 'attract';
    const lift = projection.lift;
    for (let i = 0; i < coins.length; i += 1) {
      const coin = coins[i];
      const image = this.coinImages[i];
      if (!show || !coin.active) {
        if (image.body.visible) {
          image.body.setVisible(false);
          image.shadow.setVisible(false);
        }
        continue;
      }
      projection.toScreen(coin.x, coin.y, 0, screenPoint);
      const onScreen = screenPoint.x > this.view.x - 60 && screenPoint.x < this.view.right + 60 && screenPoint.y > this.view.y - 60 && screenPoint.y < this.view.bottom + 60;
      image.body.setVisible(onScreen);
      image.shadow.setVisible(onScreen);
      if (!onScreen) continue;
      const turn = time / CASH.spinMs + coin.phase;
      const frame = this.coinFrames[Math.floor((turn - Math.floor(turn)) * 8) % 8];
      const z = CASH.height + Math.sin(turn * Math.PI * 2) * CASH.bob - COIN_RADIUS * 0.15;
      image.shadow.setPosition(screenPoint.x, screenPoint.y);
      image.body
        .setTexture(frame.key)
        .setOrigin(frame.originX, frame.originY)
        .setScale(1 / frame.scale)
        .setPosition(screenPoint.x, screenPoint.y - z * lift)
        .setDepth(depthAt(coin.x, coin.y));
    }
  }

  // A world position in canvas pixels. For things drawn over the world by UIScene.
  pointOnCanvas(x, y, z, out) {
    const camera = this.cameras.main;
    projection.toScreen(x, y, z, screenPoint);
    out.x = (screenPoint.x - this.view.x) * camera.zoom;
    out.y = (screenPoint.y - this.view.y) * camera.zoom;
    return out;
  }

  // ------------------------------------------------------------------------------------------
  // Camera
  // ------------------------------------------------------------------------------------------

  // The car looks the same size on every screen; physics never changes with screen shape.
  applyFraming() {
    const camera = this.cameras.main;
    const { width, height } = this.scale;
    camera.setSize(width, height);
    this.baseZoom = Math.min(width, height) / VIEW.shortSideWorldUnits;
    camera.setZoom(this.baseZoom * this.rig.zoom * this.shot.zoom);
    this.centerCamera();
  }

  // The camera glides towards the menus' shot (zoom in log steps, so zooming in and out feel alike).
  stepShot(dt) {
    const k = 1 - Math.exp(-MENU_CAMERA.ease * dt);
    const target = this.shotTarget;
    this.shot.zoom = Math.exp(Math.log(this.shot.zoom) + (Math.log(target.zoom) - Math.log(this.shot.zoom)) * k);
    this.shot.lift += (target.lift - this.shot.lift) * k;
    if (Math.abs(this.shot.zoom - target.zoom) < 1e-3) this.shot.zoom = target.zoom;
  }

  // Look-ahead, speed zoom and shake are worked out by the rig; this applies them to the camera.
  followCar(dt) {
    const camera = this.cameras.main;
    this.stepShot(dt);
    this.rig.update(this.sim.player, dt, camera.width / this.baseZoom / 2, camera.height / this.baseZoom / 2);
    camera.setZoom(this.baseZoom * this.rig.zoom * this.shot.zoom);
    this.centerCamera();
  }

  snapCamera() {
    this.rig.reset(this.sim.player.x, this.sim.player.y);
    this.cameras.main.setZoom(this.baseZoom * this.shot.zoom);
    this.centerCamera();
  }

  centerCamera() {
    const camera = this.cameras.main;
    projection.toScreen(this.rig.x, this.rig.y, 0, screenPoint);
    // A shot's lift moves the view down, so the car sits higher on the screen.
    camera.centerOn(screenPoint.x + this.rig.shakeX, screenPoint.y + this.rig.shakeY + (this.shot.lift * camera.height) / camera.zoom);
    const halfW = camera.width / camera.zoom / 2;
    const halfH = camera.height / camera.zoom / 2;
    Object.assign(this.simView, { cx: screenPoint.x, cy: screenPoint.y, halfW, halfH });
    Object.assign(this.view, { x: screenPoint.x - halfW, y: screenPoint.y - halfH, right: screenPoint.x + halfW, bottom: screenPoint.y + halfH });
  }

  // The camera setup changed (debug tool): re-turn and re-tilt the ground, redraw everything for
  // the new view.
  onViewChanged() {
    this.layers.applyProjection();
    this.scenery.redraw();
    this.looks = this.makeLooks();
    this.playerView.setLook(this.looks.player);
    for (const view of this.patrolViews) view.setLook(this.looks.police);
    for (const police of this.sim.police) {
      if (police.view) police.view.setLook(police.alive ? this.lookFor(police) : this.wreckLookFor(police));
    }
    this.bakeCrate();
    this.bakeCash();
    this.helicopterView.redraw();
    this.jetView.redraw();
    releaseOtherViews(this, projection.key);
    this.centerCamera();
  }

  // ------------------------------------------------------------------------------------------
  // Sound
  // ------------------------------------------------------------------------------------------

  updateAudio(dt) {
    const player = this.sim.player;
    let nearest = Infinity;
    if (this.mode !== 'attract') {
      for (const police of this.sim.police) {
        if (!police.alive) continue;
        nearest = Math.min(nearest, Math.hypot(police.model.x - player.x, police.model.y - player.y));
      }
    }
    this.audio.update(dt, {
      driving: this.mode === 'playing' && !this.turntable,
      speed: player.speed / player.handling.topSpeed,
      slip: Math.abs(player.lateralSpeed),
      sirenDistance: this.mode === 'playing' ? nearest : Infinity,
      helicopter: this.mode === 'playing' && this.sim.helicopter.active,
    });
  }

  // ------------------------------------------------------------------------------------------
  // Debug turntable: the car turns on the spot.
  // ------------------------------------------------------------------------------------------

  setTurntable(on) {
    if (this.mode !== 'playing') return;
    const car = this.sim.player;
    this.turntable = on;
    car.reset(car.x, car.y, car.heading);
    if (!on) car.launch(car.handling.topSpeed);
  }

  spinInPlace(steer, dt) {
    const car = this.sim.player;
    const rate = steer !== 0 ? steer * DEV_PANEL.turntableTurnDeg : DEV_PANEL.turntableSpinDeg;
    car.heading = wrapAngle(car.heading + degToRad(rate) * dt);
  }

  // ------------------------------------------------------------------------------------------
  // Debug (only with ?debug in the address)
  // ------------------------------------------------------------------------------------------

  getDebugState() {
    const car = this.sim.player;
    const camera = this.cameras.main;
    const sprite = this.playerView.sprite;
    return {
      x: car.x,
      y: car.y,
      heading: car.heading,
      speed: car.speed,
      driftDeg: car.driftAngleDeg,
      slipAngle: car.slipAngle,
      chassisRoll: car.chassisRoll,
      trauma: this.rig.trauma,
      carScale: car.scale,
      held: this.sim.powerUps.kind,
      warnings: this.radar.threats.length,
      isFalling: car.isFalling,
      chunkX: this.sim.chunks.cx,
      chunkY: this.sim.chunks.cy,
      chunksLoaded: this.sim.chunks.active.size,
      shapes: this.sim.world.shapes.length,
      propsInUse: this.scenery.items.length,
      propsFree: this.scenery.freeProps.length,
      mode: this.mode,
      runState: this.sim.state,
      runTime: this.sim.time,
      police: this.sim.alivePolice,
      cars: this.sim.activeCars,
      wrecks: this.sim.stats.wrecks,
      nearMisses: this.sim.stats.nearMisses,
      powerHeld: this.sim.powerUps.held,
      crate: this.sim.powerUps.crate.active,
      preset: this.registry.get('handlingPreset'),
      skidMarks: this.skids.activeCount,
      cameraX: camera.midPoint.x,
      cameraY: camera.midPoint.y,
      zoom: camera.zoom,
      paused: this.scene.isPaused(),
      view: projection.viewId,
      azimuth: projection.azimuthDeg,
      elevation: projection.elevationDeg,
      groundScaleY: this.layers.groundScaleY,
      spriteX: sprite.x,
      spriteY: sprite.y,
      spriteFrame: sprite.frame.name,
      spriteRotation: sprite.rotation,
      carDepth: sprite.depth,
      cameraRotation: camera.rotation,
      groundRotation: this.carShadows.parentContainer.rotation,
      spriteScaleX: sprite.scaleX,
      spriteScaleY: sprite.scaleY,
      turntable: this.turntable,
      simTime: this.simTime,
      visibleProps: this.scenery.items.filter((item) => item.body.visible).length,
      platform: PlatformManager.platformId,
      storage: PlatformManager.storageKind,
      audioAllowed: this.audio.platformAllowed,
      soundOn: this.audio.soundOn,
      audioPaused: this.audio.paused || this.audio.platformPaused,
      policePool: this.sim.police.length,
      freeViews: this.freeViews.length,
      textures: this.textures.getTextureKeys().length,
    };
  }

}

function comboText(count) {
  if (count === 2) return 'DOUBLE WRECK!';
  if (count === 3) return 'TRIPLE WRECK!';
  return `${count}× PILE-UP!`;
}

// Whole minutes and seconds, as 6:00.
function clock(seconds) {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
