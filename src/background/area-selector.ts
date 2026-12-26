import type { CaptureArea } from '../types/session';

/**
 * Lets the user drag a rectangle over the page. Resolves with the area, or with
 * null if they cancel.
 *
 * Chrome copies this function's source into the page, so it must not use
 * anything from outside its own body.
 */
export function selectAreaOnPage(): Promise<CaptureArea | null> {
  const HOST_ID = 'session-recorder-area-selector';
  const MIN_SIZE = 40;
  const GAP = 8;
  const HINT_TOP = 16;
  // A forgotten selection must not start a recording much later.
  const TIMEOUT_MS = 2 * 60 * 1000;

  document.getElementById(HOST_ID)?.remove();

  return new Promise((resolve) => {
    // Styles are set through the DOM because the page's own CSP may block <style>.
    const create = (tag: string, css: string, text = '') => {
      const element = document.createElement(tag);
      element.style.cssText = css;
      element.textContent = text;
      return element;
    };
    const font = 'font:500 13px/1.4 system-ui,sans-serif;';
    const button = `${font}border:0;border-radius:6px;padding:7px 12px;cursor:pointer;color:#fff;`;

    const host = create('div', '');
    host.id = HOST_ID;
    // A modal dialog sits above everything on the page and takes the keyboard focus.
    const dialog = create(
      'dialog',
      'position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;' +
        'border:0;outline:0;overflow:hidden;background:rgba(15,23,42,.45);cursor:crosshair;touch-action:none;user-select:none;'
    ) as HTMLDialogElement;
    const box = create(
      'div',
      'position:fixed;display:none;box-sizing:border-box;border:2px solid #dc2626;box-shadow:0 0 0 200vmax rgba(15,23,42,.45);pointer-events:none;'
    );
    const hint = create(
      'div',
      `${font}position:fixed;top:${HINT_TOP}px;left:50%;transform:translateX(-50%);background:#0f172a;color:#fff;padding:8px 14px;border-radius:8px;pointer-events:none;`,
      'Drag to select the area to record. Press Esc to cancel.'
    );
    const toolbar = create('div', 'position:fixed;display:none;gap:8px;cursor:default;');
    const startButton = create('button', `${button}background:#dc2626;`, 'Start Recording');
    const cancelButton = create('button', `${button}background:#334155;`, 'Cancel');
    toolbar.append(startButton, cancelButton);
    dialog.append(box, hint, toolbar);
    host.attachShadow({ mode: 'open' }).append(dialog);

    let origin: { x: number; y: number } | null = null;
    let area = { x: 0, y: 0, width: 0, height: 0 };
    const isLargeEnough = () => area.width >= MIN_SIZE && area.height >= MIN_SIZE;

    const finish = (result: CaptureArea | null) => {
      clearTimeout(timeout);
      window.removeEventListener('resize', cancel);
      host.remove();
      // Wait until the overlay is off the screen, so it is not in the recording.
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(result)));
    };
    const cancel = () => finish(null);
    const confirm = () => {
      if (!isLargeEnough()) return;
      const unit = window.innerWidth;
      finish({ x: area.x / unit, y: area.y / unit, width: area.width / unit, height: area.height / unit });
    };
    const timeout = setTimeout(cancel, TIMEOUT_MS);

    const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
    dialog.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.composedPath().includes(toolbar)) return;
      event.preventDefault();
      dialog.setPointerCapture(event.pointerId);
      origin = { x: event.clientX, y: event.clientY };
      toolbar.style.display = 'none';
    });
    dialog.addEventListener('pointermove', (event) => {
      if (!origin) return;
      const x = clamp(event.clientX, window.innerWidth);
      const y = clamp(event.clientY, window.innerHeight);
      area = {
        x: Math.min(origin.x, x),
        y: Math.min(origin.y, y),
        width: Math.abs(x - origin.x),
        height: Math.abs(y - origin.y),
      };
      dialog.style.background = 'transparent';
      box.style.display = 'block';
      box.style.left = `${area.x}px`;
      box.style.top = `${area.y}px`;
      box.style.width = `${area.width}px`;
      box.style.height = `${area.height}px`;
      hint.textContent = `${Math.round(area.width)} × ${Math.round(area.height)}`;
    });
    dialog.addEventListener('pointerup', () => {
      if (!origin) return;
      origin = null;
      if (!isLargeEnough()) {
        hint.textContent = 'That area is too small. Drag to select a larger one.';
        return;
      }
      hint.textContent = 'Drag again to change the area.';
      toolbar.style.display = 'flex';
      // Centered above the area if there is room, otherwise inside its upper edge.
      const { offsetWidth, offsetHeight } = toolbar;
      const above = area.y - offsetHeight - GAP;
      const top = above >= GAP ? above : area.y + GAP;
      const left = area.x + (area.width - offsetWidth) / 2;
      toolbar.style.top = `${top}px`;
      toolbar.style.left = `${Math.max(GAP, Math.min(left, window.innerWidth - offsetWidth - GAP))}px`;
      // The hint is at the top of the page too, so move it down when they would overlap.
      const isHintInTheWay = top < HINT_TOP + hint.offsetHeight + GAP;
      hint.style.top = isHintInTheWay ? 'auto' : `${HINT_TOP}px`;
      hint.style.bottom = isHintInTheWay ? `${HINT_TOP}px` : 'auto';
      startButton.focus();
    });
    startButton.addEventListener('click', confirm);
    cancelButton.addEventListener('click', cancel);
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      cancel();
    });
    // The page must not react to keys pressed while selecting.
    dialog.addEventListener('keydown', (event) => event.stopPropagation());
    window.addEventListener('resize', cancel);

    document.documentElement.append(host);
    dialog.showModal();
  });
}
