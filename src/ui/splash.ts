// Full-page loading screen shown until the first view is ready. Its markup and styles
// are inline in index.html, so it is up before this bundle has even downloaded.

const root = () => document.getElementById('splash');

let shown = 0.04;
let finished = false;
let stageText = '';
let stageAt = 0;

/**
 * Advance the bar (it only ever moves forward). The screen shows just the bar; the
 * stage name goes to assistive technology as the bar's value text.
 */
export function splashStage(text: string, progress: number, next = progress) {
  if (finished) return;
  const now = performance.now();
  if (text !== stageText) {
    stageText = text;
    stageAt = now;
  }
  // within a stage, creep toward the next stage's start (never reaching it): a stage
  // that takes a while, like tiles from a slow server, still shows movement
  const creep = 1 - Math.exp(-(now - stageAt) / 4000);
  progress += (next - progress) * 0.9 * creep;
  shown = Math.max(shown, Math.min(0.97, progress));
  const fill = document.getElementById('splash-fill');
  if (fill) fill.style.width = `${shown * 100}%`;
  const bar = document.getElementById('splash-bar');
  if (bar) {
    bar.setAttribute('aria-valuenow', String(Math.round(shown * 100)));
    if (bar.getAttribute('aria-valuetext') !== text) bar.setAttribute('aria-valuetext', text);
  }
}

/** Fill the bar and fade the screen out. */
export function splashDone() {
  if (finished) return;
  finished = true;
  const el = root();
  if (!el) return;
  const fill = document.getElementById('splash-fill');
  if (fill) fill.style.width = '100%';
  // let the bar reach the end before the fade starts
  setTimeout(() => {
    el.classList.add('done');
    // the panels arrive as the screen fades (see "motion" in style.css)
    document.body.classList.add('ui-enter');
    setTimeout(() => document.body.classList.remove('ui-enter'), 1600);
    el.setAttribute('aria-busy', 'false');
    // gone from the tree once faded: nothing left to composite over the map
    setTimeout(() => el.remove(), 800);
  }, 250);
}

/** The person skipped it (the button in index.html). */
export function splashDismissed() {
  return finished || !!root()?.classList.contains('done');
}
