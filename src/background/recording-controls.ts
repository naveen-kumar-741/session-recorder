import type { CaptureArea } from '../types/session';

export interface RecordingControlsState {
  isPaused: boolean;
  elapsedMs: number;
  /** The controls stay outside this area if they can, so they are not in the video. */
  area: CaptureArea | null;
}

/**
 * Shows on the page that it is being recorded, with buttons to pause and stop.
 * Call it again to update the controls, or with null to remove them.
 *
 * Chrome copies this function's source into the page, so it must not use
 * anything from outside its own body.
 */
export function updateRecordingControls(state: RecordingControlsState | null) {
  interface Controls {
    update(state: RecordingControlsState): void;
    remove(): void;
  }
  // Extension scripts share these globals between calls. The page cannot see them.
  const scope = globalThis as unknown as { sessionRecorderControls?: Controls };

  if (!state) {
    scope.sessionRecorderControls?.remove();
    return;
  }
  scope.sessionRecorderControls ??= createControls();
  scope.sessionRecorderControls.update(state);

  function createControls(): Controls {
    const MARGIN = 16;
    // Styles are set through the DOM because the page's own CSP may block <style>.
    const create = (tag: string, css: string, text = '') => {
      const element = document.createElement(tag);
      element.style.cssText = css;
      element.textContent = text;
      return element;
    };
    const font = 'font:600 13px/1.4 system-ui,sans-serif;';
    const button = `${font}border:0;border-radius:6px;padding:5px 10px;cursor:pointer;color:#fff;`;

    const host = create('div', 'all:initial;position:fixed;z-index:2147483647;');
    host.id = 'session-recorder-controls';
    const bar = create(
      'div',
      'display:flex;align-items:center;gap:8px;padding:7px 8px 7px 12px;border-radius:10px;background:#0f172a;color:#fff;' +
        'box-shadow:0 4px 16px rgba(0,0,0,.35),0 0 0 1px rgba(255,255,255,.15);cursor:grab;user-select:none;touch-action:none;white-space:nowrap;'
    );
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Session Recorder');
    // Not animated: every repaint would add a frame to the recording.
    const dot = create('span', 'width:10px;height:10px;border-radius:50%;');
    const label = create('span', `${font}font-variant-numeric:tabular-nums;margin-right:4px;`);
    const pauseButton = create('button', `${button}background:#334155;`) as HTMLButtonElement;
    const stopButton = create('button', `${button}background:#dc2626;`, 'Stop') as HTMLButtonElement;
    bar.append(dot, label, pauseButton, stopButton);
    host.attachShadow({ mode: 'open' }).append(bar);

    let current: RecordingControlsState;
    let updatedAt = 0;
    let draggedTo: { x: number; y: number } | null = null;

    const showTime = () => {
      const elapsedMs = current.elapsedMs + (current.isPaused ? 0 : Date.now() - updatedAt);
      const seconds = Math.floor(elapsedMs / 1000);
      const parts = [Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0'));
      if (seconds >= 3600) parts.unshift(String(Math.floor(seconds / 3600)));
      const text = `${current.isPaused ? 'Paused' : 'Recording'} ${parts.join(':')}`;
      if (label.textContent !== text) label.textContent = text;
    };

    const place = () => {
      const { offsetWidth: width, offsetHeight: height } = host;
      const right = window.innerWidth - width - MARGIN;
      const bottom = window.innerHeight - height - MARGIN;
      const corners = [
        { x: MARGIN, y: bottom },
        { x: right, y: bottom },
        { x: MARGIN, y: MARGIN },
        { x: right, y: MARGIN },
      ];
      const { area } = current;
      // Every value is a fraction of the viewport width; see CaptureArea.
      const unit = window.innerWidth;
      const isOutsideArea = ({ x, y }: { x: number; y: number }) =>
        !area ||
        x + width <= area.x * unit ||
        x >= (area.x + area.width) * unit ||
        y + height <= area.y * unit ||
        y >= (area.y + area.height) * unit;
      const target = draggedTo ?? corners.find(isOutsideArea) ?? corners[0];
      host.style.left = `${Math.max(0, Math.min(target.x, window.innerWidth - width))}px`;
      host.style.top = `${Math.max(0, Math.min(target.y, window.innerHeight - height))}px`;
    };

    const remove = () => {
      clearInterval(timer);
      window.removeEventListener('resize', place);
      window.removeEventListener('pagehide', remove);
      host.remove();
      delete scope.sessionRecorderControls;
    };

    const send = async (event: Event, type: string) => {
      // Only the user may control the recording, not the page's own scripts.
      if (!event.isTrusted) return;
      pauseButton.disabled = stopButton.disabled = true;
      try {
        await chrome.runtime.sendMessage({ type });
        pauseButton.disabled = stopButton.disabled = false;
        if (type === 'STOP_RECORDING') remove();
      } catch {
        // The extension was reloaded or removed, so nothing is recording anymore.
        remove();
      }
    };
    pauseButton.addEventListener('click', (event) => {
      void send(event, current.isPaused ? 'RESUME_RECORDING' : 'PAUSE_RECORDING');
    });
    stopButton.addEventListener('click', (event) => void send(event, 'STOP_RECORDING'));

    bar.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      bar.setPointerCapture(event.pointerId);
      const start = host.getBoundingClientRect();
      const offset = { x: event.clientX - start.left, y: event.clientY - start.top };
      const drag = (move: PointerEvent) => {
        draggedTo = { x: move.clientX - offset.x, y: move.clientY - offset.y };
        place();
      };
      bar.addEventListener('pointermove', drag);
      bar.addEventListener('lostpointercapture', () => bar.removeEventListener('pointermove', drag), { once: true });
    });
    // The page must not react to clicks and keys meant for the controls.
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup']) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }

    const timer = setInterval(showTime, 500);
    window.addEventListener('resize', place);
    // Going back can bring a page back as it was, but by then the recording may be over.
    window.addEventListener('pagehide', remove);

    return {
      update(next) {
        current = next;
        updatedAt = Date.now();
        dot.style.background = next.isPaused ? '#94a3b8' : '#ef4444';
        pauseButton.textContent = next.isPaused ? 'Resume' : 'Pause';
        showTime();
        if (!host.isConnected) document.documentElement.append(host);
        place();
      },
      remove,
    };
  }
}
