import { HANDOVER } from '../config/tuning.js';
import { button, el, uiRoot } from './dom.js';
import { dt, setDisplay } from './displayFont.js';

// Straight on to what was just won (HANDOVER, driven by GameScene.handOver): a slanted sweep of colour crosses the
// screen, covering it while the world changes underneath, then uncovers it; the new map's or car's name stamps on,
// with TOUCH TO DRIVE, and a small RESULTS button goes back to the coins. Transform and opacity only, so it keeps
// moving while the world is redrawn. Touches go through to the steering surface, except on RESULTS.
export class Handover {
  constructor({ onResults }) {
    this.band = el('div', 'handover-band');
    this.sweep = el('div', 'handover-sweep', [this.band]);
    this.line = dt('handover-line', '');
    this.head = dt('handover-head', '');
    this.drive = dt('handover-drive', '');
    this.stamp = el('div', 'handover-stamp', [this.line, this.head, this.drive]);
    this.results = button('btn btn-secondary handover-results', el('span', 'btn-inner', [dt('', HANDOVER.results)]), () => onResults(), 'Back to the results');
    this.node = el('div', 'handover', [this.sweep, this.stamp, this.results]);
    this.node.hidden = true;
    uiRoot().append(this.node);
    this.timers = [];
  }

  // colour: the sweep's. covered: called once the screen is covered (the world can change then).
  sweepIn(colour, covered) {
    this.clearTimers();
    this.node.hidden = false;
    this.stamp.hidden = true;
    this.results.hidden = true;
    this.node.classList.remove('handover-leaving');
    this.band.style.setProperty('--sweep', colour);
    this.sweep.hidden = false;
    this.play(this.sweep, 'handover-in', HANDOVER.sweepInMs);
    // Two frames after the covering ends, so the screen is covered before the heavy redraw starts.
    this.later(HANDOVER.sweepInMs + 30, () => requestAnimationFrame(() => covered()));
  }

  // The sweep moves on off the screen; the name stamps on as it goes.
  reveal(line, head, drive) {
    this.play(this.sweep, 'handover-out', HANDOVER.sweepOutMs);
    this.later(HANDOVER.sweepOutMs, () => (this.sweep.hidden = true));
    setDisplay(this.line, line);
    setDisplay(this.head, head);
    setDisplay(this.drive, drive);
    this.later(HANDOVER.sweepOutMs * 0.45, () => {
      this.stamp.hidden = false;
      this.play(this.stamp, 'handover-stamp-in', 520);
      this.results.hidden = false;
    });
  }

  // The first touch: it all fades away as the car drives off.
  leave() {
    this.clearTimers();
    this.results.hidden = true;
    this.node.classList.add('handover-leaving');
    this.later(260, () => this.hide());
  }

  hide() {
    this.clearTimers();
    this.node.hidden = true;
    this.node.classList.remove('handover-leaving');
  }

  play(node, className, ms) {
    node.classList.remove('handover-in', 'handover-out', 'handover-stamp-in');
    void node.offsetWidth; // restart the animation
    node.style.animationDuration = `${ms}ms`;
    node.classList.add(className);
  }

  later(ms, fn) {
    this.timers.push(setTimeout(fn, ms));
  }

  clearTimers() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }
}
