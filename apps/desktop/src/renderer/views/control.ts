import type { InputArgs } from '../api';

/** The can's viewport, in CSS px. Every input is mapped into it. */
const VIEW_W = 1280;
const VIEW_H = 800;
const DEFAULT_RATIO = VIEW_W / VIEW_H;

type Button = 'left' | 'middle' | 'right';
type MoveButton = Button | 'none';
const BUTTONS: Record<number, Button> = { 0: 'left', 1: 'middle', 2: 'right' };

/** CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The part of the image that is actually drawn (object-fit: contain letterboxes it inside the frame),
 * in client px. Pointer positions are measured against this, not the element box.
 */
export function drawnRect(img: HTMLImageElement): Rect {
  const r = img.getBoundingClientRect();
  const ratio = img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : DEFAULT_RATIO;
  if (r.width / r.height > ratio) {
    const width = r.height * ratio;
    return { left: r.left + (r.width - width) / 2, top: r.top, width, height: r.height };
  }
  const height = r.width / ratio;
  return { left: r.left, top: r.top + (r.height - height) / 2, width: r.width, height };
}

/**
 * Turns a person's pointer and keyboard into can input. Pointer moves are throttled to one per frame,
 * wheel deltas are summed per frame, and every send is fire-and-forget.
 *
 * The page takes keys only while it is active: a click inside the frame activates it, a click outside
 * or a blur deactivates it. While active, Escape goes to the page, not back to the grid.
 */
export class PageControl {
  private active = false;
  private pressed: Button | null = null;
  private moveFrame = 0;
  private pendingMove: { x: number; y: number; button: MoveButton; modifiers: number } | null = null;
  private wheelFrame = 0;
  private wheel = { x: 0, y: 0, at: { x: VIEW_W / 2, y: VIEW_H / 2 }, modifiers: 0 };
  private readonly onWindowMove = (e: MouseEvent) => this.dragMove(e);
  private readonly onWindowUp = (e: MouseEvent) => this.release(e);

  constructor(
    private readonly stage: HTMLElement,
    private readonly frame: HTMLElement,
    private readonly img: HTMLImageElement,
    private readonly send: (args: InputArgs) => void,
  ) {
    frame.tabIndex = 0;
    frame.addEventListener('mousedown', e => this.press(e));
    frame.addEventListener('mousemove', e => this.hover(e));
    frame.addEventListener('contextmenu', e => e.preventDefault());
    frame.addEventListener('wheel', e => this.scroll(e), { passive: false });
    frame.addEventListener('keydown', e => this.keyDown(e));
    frame.addEventListener('keyup', e => this.keyUp(e));
    frame.addEventListener('paste', e => this.paste(e));
    frame.addEventListener('blur', () => this.deactivate());
    // A press on the dark deck around the page (not the page itself) leaves the page.
    stage.addEventListener('mousedown', e => {
      if (!frame.contains(e.target as Node)) this.deactivate();
    });
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Drops any press, pending move or wheel and leaves the page. Called when a can is shown or hidden. */
  reset(): void {
    this.deactivate();
    this.stopDrag();
    this.pressed = null;
    window.cancelAnimationFrame(this.moveFrame);
    window.cancelAnimationFrame(this.wheelFrame);
    this.moveFrame = 0;
    this.wheelFrame = 0;
    this.pendingMove = null;
    this.wheel = { x: 0, y: 0, at: { x: VIEW_W / 2, y: VIEW_H / 2 }, modifiers: 0 };
  }

  /** Map a client point to viewport px; null when the point is outside the drawn page. */
  private toView(clientX: number, clientY: number, clamp: boolean): { x: number; y: number } | null {
    const d = drawnRect(this.img);
    if (d.width <= 0 || d.height <= 0) return null;
    let fx = (clientX - d.left) / d.width;
    let fy = (clientY - d.top) / d.height;
    if (!clamp && (fx < 0 || fx > 1 || fy < 0 || fy > 1)) return null;
    fx = Math.min(1, Math.max(0, fx));
    fy = Math.min(1, Math.max(0, fy));
    return { x: Math.round(fx * VIEW_W * 10) / 10, y: Math.round(fy * VIEW_H * 10) / 10 };
  }

  private press(e: MouseEvent): void {
    const button = BUTTONS[e.button];
    if (!button) return;
    const at = this.toView(e.clientX, e.clientY, false);
    // The letterbox bars are not the page: clicks there neither reach the page nor activate it.
    if (!at) return;
    e.preventDefault();
    this.frame.focus({ preventScroll: true });
    this.activate();
    this.pressed = button;
    window.addEventListener('mousemove', this.onWindowMove);
    window.addEventListener('mouseup', this.onWindowUp);
    this.send({ kind: 'mouse', type: 'mousePressed', x: at.x, y: at.y, button, clickCount: e.detail || 1, modifiers: modifiersOf(e) });
  }

  private hover(e: MouseEvent): void {
    if (this.pressed) return; // the window listener carries the drag
    const at = this.toView(e.clientX, e.clientY, false);
    if (at) this.queueMove(at, 'none', modifiersOf(e));
  }

  private dragMove(e: MouseEvent): void {
    if (!this.pressed) return;
    const at = this.toView(e.clientX, e.clientY, true);
    if (at) this.queueMove(at, this.pressed, modifiersOf(e));
  }

  private release(e: MouseEvent): void {
    if (!this.pressed) return;
    const button = BUTTONS[e.button] ?? this.pressed;
    const at = this.toView(e.clientX, e.clientY, true) ?? { x: 0, y: 0 };
    this.stopDrag();
    this.pressed = null;
    this.send({ kind: 'mouse', type: 'mouseReleased', x: at.x, y: at.y, button, clickCount: e.detail || 1, modifiers: modifiersOf(e) });
  }

  private stopDrag(): void {
    window.removeEventListener('mousemove', this.onWindowMove);
    window.removeEventListener('mouseup', this.onWindowUp);
  }

  /** Keeps only the latest pointer position, and sends it once per frame. */
  private queueMove(at: { x: number; y: number }, button: MoveButton, modifiers: number): void {
    this.pendingMove = { x: at.x, y: at.y, button, modifiers };
    if (this.moveFrame) return;
    this.moveFrame = window.requestAnimationFrame(() => {
      this.moveFrame = 0;
      const p = this.pendingMove;
      this.pendingMove = null;
      if (p) this.send({ kind: 'mouse', type: 'mouseMoved', x: p.x, y: p.y, button: p.button, modifiers: p.modifiers });
    });
  }

  private scroll(e: WheelEvent): void {
    e.preventDefault();
    const at = this.toView(e.clientX, e.clientY, true);
    if (!at) return;
    this.wheel.x += e.deltaX;
    this.wheel.y += e.deltaY;
    this.wheel.at = at;
    this.wheel.modifiers = modifiersOf(e);
    if (this.wheelFrame) return;
    this.wheelFrame = window.requestAnimationFrame(() => {
      this.wheelFrame = 0;
      const { x, y, at: pos, modifiers } = this.wheel;
      this.wheel.x = 0;
      this.wheel.y = 0;
      if (x === 0 && y === 0) return;
      this.send({ kind: 'mouse', type: 'mouseWheel', x: pos.x, y: pos.y, deltaX: x, deltaY: y, modifiers });
    });
  }

  private keyDown(e: KeyboardEvent): void {
    if (!this.active) return;
    // Ctrl/Cmd+V is left to the browser: the paste event carries the text as one input.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
    e.stopPropagation(); // the page owns the keys now: Escape does not go back to the grid
    e.preventDefault();
    if (e.isComposing) return;
    const base = {
      kind: 'key' as const,
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode || undefined,
      modifiers: modifiersOf(e),
    };
    this.send({ ...base, type: 'rawKeyDown' });
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      this.send({ ...base, type: 'char', text: e.key });
    } else if (e.key === 'Enter') {
      this.send({ ...base, type: 'char', text: '\r' });
    }
  }

  private keyUp(e: KeyboardEvent): void {
    if (!this.active) return;
    e.stopPropagation();
    e.preventDefault();
    this.send({
      kind: 'key',
      type: 'keyUp',
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode || undefined,
      modifiers: modifiersOf(e),
    });
  }

  private paste(e: ClipboardEvent): void {
    if (!this.active) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (text) this.send({ kind: 'text', text });
  }

  private activate(): void {
    if (this.active) return;
    this.active = true;
    this.frame.classList.add('is-active');
  }

  private deactivate(): void {
    if (!this.active) return;
    this.active = false;
    this.frame.classList.remove('is-active');
  }
}
