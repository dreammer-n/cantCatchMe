import * as Phaser from 'phaser';
import { HANDOVER, SHARE } from '../config/tuning.js';
import { PlatformManager } from '../platform/PlatformManager.js';
import { Garage, formatClock } from '../systems/ScoreSystem.js';
import { Guide } from '../ui/Guide.js';
import { boardAvailable, boardOpen, openLeaderboard } from '../ui/Leaderboard.js';
import { GameOverScreen, simulateAd } from '../ui/Screens.js';

// Results after a crash: survival time, best, police wrecked, close calls, best combo, coins earned, with
// the offer to double them by watching an ad.
// Retry with the button, Enter / Space / R or gamepad A.
export class GameOverScene extends Phaser.Scene {
  constructor() {
    super('GameOverScene');
  }

  init(data) {
    this.result = data;
  }

  create() {
    this.controls = this.registry.get('input');
    this.audio = this.registry.get('audio');
    if (!this.screen) {
      this.screen = new GameOverScreen({
        onRetry: () => this.retry(),
        onMenu: () => this.toMenu(),
        onGarage: () => this.openGarage(),
        onDouble: () => this.doubleCoins(),
        onFeedback: (choice) => this.feedback(choice),
        onPrize: () => this.openGarage({ show: Garage.prize && Garage.prize.id }),
        onBoard: () => this.openBoard(),
        onShare: () => this.share(),
      });
    }
    this.adBusy = false;
    this.handing = false; // the handover to a new map or car is on (GameScene.handOver)
    this.screen.show({ ...this.result, balance: Garage.coins, adMode: PlatformManager.rewardedAdMode(), boardShown: boardAvailable(), shareShown: PlatformManager.canShare() });
    // A short delay, so a key or tap meant for steering doesn't skip the results by accident.
    this.readyAt = this.time.now + 600;
    this.pointAtGarage();
    // A map unlocked or the Hypercar won: WINTER UNLOCKED! (or HYPERCAR WON!) for a moment, then straight on to it,
    // the car waiting on the road (HANDOVER). RESULTS there comes back here, to the coins and RETRY.
    if (this.result.handover && !this.result.handedOver) {
      this.result.handedOver = true;
      this.handoverTimer = this.time.delayedCall(HANDOVER.revealSeconds * 1000, () => this.handOver());
    }
    this.events.once('shutdown', () => {
      Guide.hide();
      this.screen.hide();
    });
  }

  // A new player's results: an arrow on GARAGE until they have been in it (GUIDE). It stays until GARAGE is pressed.
  pointAtGarage() {
    if (this.result.garagePointer) Guide.point(this.screen.garageButton, null, { below: true });
  }

  // The player chose something else on the results first (the garage, the board, an ad): the results stay.
  cancelHandover() {
    if (this.handoverTimer) this.handoverTimer.remove(false);
    this.handoverTimer = null;
  }

  handOver() {
    this.handoverTimer = null;
    if (this.adBusy || boardOpen() || this.screen.node.hidden || !this.scene.isActive()) return; // busy: the results stay
    Guide.hide();
    this.handing = true;
    this.screen.hide();
    this.scene.get('GameScene').handOver(this.result.handover);
  }

  // RESULTS on the way to the new map or car.
  backFromHandover() {
    this.handing = false;
    this.screen.node.hidden = false;
    this.screen.showCoins(Garage.coins);
    this.readyAt = this.time.now + 400;
    this.pointAtGarage();
  }

  // Where the platform can share (Bridge), or the browser's share sheet when there is no platform.
  share() {
    if (this.adBusy || this.handing) return;
    this.audio.play('click');
    PlatformManager.share(SHARE.id, SHARE.local.replace('{t}', formatClock(this.result.summary.time)));
  }

  update(time) {
    if (this.handing || time < this.readyAt || this.adBusy || boardOpen() || this.screen.node.hidden) return;
    const command = this.controls.getCommand();
    if (command.confirmPressed || command.restartPressed) this.retry();
  }

  // The reward is given only if the ad was really earned, and only once for a run.
  async doubleCoins() {
    const result = this.result;
    if (this.adBusy || result.doubled) return;
    this.cancelHandover();
    this.adBusy = true;
    this.audio.play('click');
    this.screen.setDoubleState('busy');
    const earned = PlatformManager.rewardedAdMode() === 'simulated' ? await simulateAd() : await PlatformManager.showRewardedAd();
    this.adBusy = false;
    if (!earned) {
      this.screen.setDoubleState('failed', PlatformManager.rewardedOutcome);
      return;
    }
    result.doubled = true;
    Garage.award(result.coins.total);
    PlatformManager.flush();
    this.screen.showDoubled(result.coins.total, Garage.coins);
  }

  // The one question (FEEDBACK): the answer goes to Playgama's stats, with the run's number, and nothing else.
  feedback(choice) {
    this.audio.play('click');
    PlatformManager.sendEvent('feedback', { choice, run_number: Math.min(this.result.runNumber || 0, 50) });
    PlatformManager.flush();
    this.screen.thankFeedback();
  }

  // The HARD START leaderboard (ui/Leaderboard.js), over the results; BACK comes back to them.
  openBoard() {
    if (this.adBusy || this.screen.node.hidden) return;
    this.cancelHandover();
    Guide.hide();
    openLeaderboard({
      under: this.screen,
      audio: this.audio,
      onClosed: () => {
        this.readyAt = this.time.now + 400;
        this.pointAtGarage();
      },
    });
  }

  // options: show (a car to open on), won (it has just been won).
  openGarage(options = {}) {
    if (this.adBusy || !this.scene.isActive() || boardOpen()) return;
    this.cancelHandover();
    this.audio.play('click');
    Guide.hide();
    this.result.garagePointer = false;
    this.screen.hide();
    this.scene.launch('GarageScene', { from: 'GameOverScene', ...options });
    this.scene.pause();
  }

  onGarageClosed() {
    this.screen.node.hidden = false;
    this.screen.showCoins(Garage.coins);
    this.readyAt = this.time.now + 400;
  }

  retry() {
    if (this.adBusy) return;
    this.audio.play('click');
    this.screen.hide();
    this.scene.get('GameScene').startRun();
    this.scene.stop();
  }

  toMenu() {
    if (this.adBusy) return;
    this.audio.play('click');
    this.screen.hide();
    this.scene.get('GameScene').enterAttract();
    this.scene.launch('MenuScene');
    this.scene.stop();
  }
}
