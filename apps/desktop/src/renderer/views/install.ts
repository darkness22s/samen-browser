import type { App, SamenApi } from '../api';
import { h, icon } from '../dom';
import { field } from './settings';

const ARROW = '<svg class="m-arrow" viewBox="0 0 12 12" aria-hidden="true"><path class="m-arrow__stem" d="M1 6h8"/><path class="m-arrow__head" d="M4.5 2.5 8 6l-3.5 3.5"/></svg>';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong. Try again.';
}

/** Left-side sheet in the settings look: one address field, an install button, errors under the field. */
export class InstallSheet {
  readonly el: HTMLElement;
  private readonly scrim: HTMLElement;
  private readonly sheet: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly error: HTMLElement;
  private readonly submit: HTMLButtonElement;
  private readonly submitLabel: HTMLElement;
  private returnFocus: HTMLElement | null = null;
  private opened = false;
  private busy = false;

  constructor(
    private readonly api: Pick<SamenApi, 'installApp'>,
    private readonly onInstalled: (app: App) => void,
  ) {
    const addr = field({
      id: 'install-url',
      label: 'App address',
      type: 'url',
      mono: true,
      placeholder: 'https://app.example.com',
      hint: 'Any site works. Installable web apps keep their own name, icon and offline data.',
    });
    this.input = addr.input;
    this.error = addr.error;
    this.input.addEventListener('input', () => {
      this.error.textContent = '';
    });

    this.submitLabel = h('span', null, 'Install app');
    this.submit = h('button', { type: 'submit', class: 'btn btn--primary' }, this.submitLabel);
    this.submit.insertAdjacentHTML('beforeend', ARROW);

    const cancel = h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => this.hide() }, 'Cancel');
    const form = h('form', { class: 'install-form', novalidate: true, onsubmit: (e: Event) => {
      e.preventDefault();
      void this.install();
    } },
      h('div', { class: 'install-field' }, addr.wrap),
      h('div', { class: 'row-actions form-actions' }, cancel, this.submit),
    );

    this.scrim = h('div', { class: 'scrim', onclick: () => this.hide() });
    this.sheet = h('aside', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Add an app', tabindex: '-1' },
      h('header', { class: 'sheet-head' },
        h('h2', { class: 'sheet-title' }, 'Add an app'),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => this.hide() }, icon('close')),
      ),
      h('div', { class: 'sheet-body' }, form),
    );
    this.el = h('div', { class: 'settings-root', hidden: true }, this.scrim, this.sheet);
  }

  get isOpen(): boolean {
    return this.opened;
  }

  mount(root: HTMLElement): void {
    root.append(this.el);
  }

  show(): void {
    if (this.opened) return;
    this.returnFocus = document.activeElement as HTMLElement | null;
    this.opened = true;
    this.input.value = '';
    this.error.textContent = '';
    this.el.hidden = false;
    void this.sheet.offsetWidth;
    this.sheet.classList.add('is-open');
    // Programmatic focus: no focus ring; a keyboard user still gets one from :focus-visible.
    (this.input.focus as (o?: FocusOptions & { focusVisible?: boolean }) => void).call(this.input, { preventScroll: true, focusVisible: false });
  }

  hide(): void {
    if (!this.opened) return;
    this.opened = false;
    this.sheet.classList.remove('is-open');
    this.el.hidden = true;
    this.returnFocus?.focus?.();
  }

  private async install(): Promise<void> {
    if (this.busy) return;
    const url = this.input.value.trim();
    this.error.textContent = '';
    if (!url) {
      this.error.textContent = 'Enter the address of the app.';
      this.input.focus();
      return;
    }
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
      this.error.textContent = 'Use a full address starting with https://.';
      this.input.focus();
      return;
    }

    this.setBusy(true);
    try {
      const app = await this.api.installApp(parsed.href);
      this.onInstalled(app);
      this.hide();
    } catch (err) {
      this.error.textContent = errorText(err);
      this.input.focus();
    } finally {
      this.setBusy(false);
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.submit.disabled = busy;
    this.submit.setAttribute('aria-busy', busy ? 'true' : 'false');
    this.submitLabel.textContent = busy ? 'Installing…' : 'Install app';
    this.input.disabled = busy;
  }
}
