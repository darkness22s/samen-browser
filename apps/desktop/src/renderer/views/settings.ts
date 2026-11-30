import type { ChromeProfile, CredentialInput, CredentialRedacted, DaemonInfo, McpConfig, ProfileInfo, SamenApi, Settings } from '../api';
import { ago, bytes, h, icon, mcpBlock } from '../dom';
import { type ThemeChoice, getTheme, setTheme } from '../theme';

/** What a skipped-files list means to the person, in one muted line. */
function skippedNote(skipped: string[]): string | null {
  if (skipped.length === 0) return null;
  if (skipped.some(f => f.includes('Cookies'))) return 'Logins were not copied because Chrome is open. Close Chrome, then refresh.';
  return 'Some files were skipped because Chrome had them open. Close Chrome, then refresh.';
}

const THEME_OPTIONS: Array<[ThemeChoice, string]> = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];

function themeRow(): HTMLElement {
  const current = getTheme();
  const buttons = THEME_OPTIONS.map(([value, label]) => h('button', {
    type: 'button',
    class: 'seg-btn',
    'aria-pressed': current === value ? 'true' : 'false',
    onclick: () => {
      setTheme(value);
      for (const b of row.querySelectorAll<HTMLElement>('.seg-btn')) {
        b.setAttribute('aria-pressed', b.dataset.value === value ? 'true' : 'false');
      }
    },
    'data-value': value,
  }, label));
  const row = h('div', { class: 'theme-row' },
    h('div', { class: 'switch-text' },
      h('span', { class: 'row-title' }, 'Theme'),
      h('span', { class: 'row-sub' }, 'Dark is the default. System follows the OS.'),
    ),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Theme' }, ...buttons),
  );
  return row;
}

interface CredForm {
  id: string | null;
  error: string;
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/;

/**
 * A switch that changes in place, so its knob slides instead of the row being rebuilt.
 * It flips at once (the click feels instant), saves, and flips back only if the save fails.
 */
function switchRow(
  title: string,
  desc: { on: string; off: string },
  checked: boolean,
  save: (next: boolean) => Promise<boolean>,
): HTMLElement {
  const sub = h('span', { class: 'row-sub' }, checked ? desc.on : desc.off);
  const set = (on: boolean) => {
    row.setAttribute('aria-checked', on ? 'true' : 'false');
    sub.textContent = on ? desc.on : desc.off;
  };
  const row: HTMLButtonElement = h('button', {
    type: 'button',
    role: 'switch',
    class: 'switch-row',
    'aria-checked': checked ? 'true' : 'false',
    onclick: async () => {
      if (row.dataset.saving) return;
      const next = row.getAttribute('aria-checked') !== 'true';
      set(next);
      row.dataset.saving = '1';
      const ok = await save(next);
      delete row.dataset.saving;
      if (!ok) set(!next);
    },
  },
    h('span', { class: 'switch-text' },
      h('span', { class: 'row-title' }, title),
      sub,
    ),
    h('span', { class: 'track', 'aria-hidden': 'true' }, h('span', { class: 'knob' })),
  );
  return row;
}

export function field(opts: {
  id: string;
  label: string;
  type?: string;
  value?: string;
  placeholder?: string;
  hint?: string;
  mono?: boolean;
  autocomplete?: string;
  required?: boolean;
}): { wrap: HTMLElement; input: HTMLInputElement; error: HTMLElement } {
  const input = h('input', {
    id: opts.id,
    type: opts.type ?? 'text',
    value: opts.value ?? '',
    placeholder: opts.placeholder,
    class: opts.mono ? 'mono' : undefined,
    autocomplete: opts.autocomplete ?? 'off',
    spellcheck: 'false',
    'aria-describedby': `${opts.id}-hint ${opts.id}-error`,
    required: opts.required,
  });
  const hint = h('p', { class: 'field-hint', id: `${opts.id}-hint` }, opts.hint ?? '');
  const error = h('p', { class: 'field-error', id: `${opts.id}-error`, role: 'alert' });
  const wrap = h('div', { class: 'field' },
    h('label', { class: 'field-label', for: opts.id }, opts.label, opts.required ? ' *' : ''),
    input,
    hint,
    error,
  );
  return { wrap, input, error };
}

export class SettingsSheet {
  readonly el: HTMLElement;
  private readonly scrim: HTMLElement;
  private readonly sheet: HTMLElement;
  private readonly credsBox: HTMLElement;
  private readonly profilesBox: HTMLElement;
  private readonly generalBox: HTMLElement;
  private readonly closeBtn: HTMLButtonElement;
  private settings: Settings | null = null;
  private creds: CredentialRedacted[] = [];
  private profiles: ProfileInfo[] = [];
  private chrome: ChromeProfile[] = [];
  private chromeAvailable = true;
  /** Chrome profiles being imported or refreshed right now (their rows show a loading state). */
  private readonly chromeBusy = new Set<string>();
  private chromeError = '';
  private pendingChrome: string | null = null;
  private form: CredForm | null = null;
  private pendingCred: string | null = null;
  private pendingProfile: string | null = null;
  private returnFocus: HTMLElement | null = null;
  private opened = false;

  constructor(
    private readonly api: SamenApi,
    private readonly mcp: McpConfig,
    private readonly daemon: () => DaemonInfo,
    private readonly onChange: () => void,
  ) {
    this.closeBtn = h('button', {
      type: 'button',
      class: 'icon-btn',
      'aria-label': 'Close settings',
      onclick: () => this.hide(),
    }, icon('close'));

    this.credsBox = h('section', { class: 'sec', 'aria-labelledby': 'sec-creds' });
    this.profilesBox = h('section', { class: 'sec', 'aria-labelledby': 'sec-profiles' });
    this.generalBox = h('section', { class: 'sec', 'aria-labelledby': 'sec-general' });

    this.scrim = h('div', { class: 'scrim', onclick: () => this.hide() });
    this.sheet = h('aside', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings', tabindex: '-1' },
      h('header', { class: 'sheet-head' },
        h('h2', { class: 'sheet-title' }, 'Settings'),
        this.closeBtn,
      ),
      h('div', { class: 'sheet-body' }, this.credsBox, this.profilesBox, this.generalBox),
    );

    this.el = h('div', { class: 'settings-root', hidden: true }, this.scrim, this.sheet);
  }

  get isOpen(): boolean {
    return this.opened;
  }

  mount(root: HTMLElement): void {
    root.append(this.el);
  }

  async show(): Promise<void> {
    if (this.opened) return;
    this.returnFocus = document.activeElement as HTMLElement | null;
    this.opened = true;
    this.el.hidden = false;
    // Set the open state now (no rAF): the transition runs from the next style flush.
    void this.sheet.offsetWidth;
    this.sheet.classList.add('is-open');
    await this.reload();
    // Focus moves into the dialog for the keyboard; no ring for a pointer opening.
    (this.sheet.focus as (o?: { focusVisible?: boolean }) => void).call(this.sheet, { focusVisible: false });
  }

  hide(): void {
    if (!this.opened) return;
    this.opened = false;
    this.form = null;
    this.pendingCred = null;
    this.pendingProfile = null;
    this.pendingChrome = null;
    this.chromeError = '';
    this.sheet.classList.remove('is-open');
    this.el.hidden = true;
    this.returnFocus?.focus?.();
  }

  private async reload(): Promise<void> {
    try {
      const [settings, creds, profiles, chrome] = await Promise.all([
        this.api.getSettings(),
        this.api.listCredentials(),
        this.api.listProfiles(),
        this.api.listChromeProfiles(),
      ]);
      this.settings = settings;
      this.creds = creds;
      this.profiles = profiles;
      this.chrome = chrome.profiles;
      this.chromeAvailable = chrome.available;
    } catch (err) {
      this.generalBox.replaceChildren(h('p', { class: 'field-error', role: 'alert' }, errorText(err)));
      return;
    }
    this.renderCreds();
    this.renderProfiles();
    this.renderGeneral();
  }

  // ---- credentials ----------------------------------------------------------

  private renderCreds(): void {
    const groups = new Map<string, CredentialRedacted[]>();
    for (const c of this.creds) {
      const list = groups.get(c.site) ?? [];
      list.push(c);
      groups.set(c.site, list);
    }
    const sites = [...groups.keys()].sort();

    const head = h('div', { class: 'sec-head' },
      h('div', { class: 'sec-intro' },
        h('h3', { class: 'sec-title', id: 'sec-creds' }, 'Credentials'),
        h('p', { class: 'sec-desc' },
          'Agents never see passwords. They call ', h('code', null, 'login'), ' and Samen fills the form.'),
      ),
      h('button', {
        type: 'button',
        class: 'btn btn--secondary',
        onclick: () => this.openForm(null),
        disabled: this.form !== null,
      }, icon('plus'), 'Add a login'),
    );

    const parts: Node[] = [head];
    if (this.form) parts.push(this.buildForm(this.form));

    if (sites.length === 0 && !this.form) {
      parts.push(h('p', { class: 'empty-note' }, 'No credentials yet. Add a site login once, and agents can then call login on that site.'));
    }

    for (const site of sites) {
      parts.push(h('div', { class: 'group' },
        h('h4', { class: 'group-site mono' }, site),
        h('ul', { class: 'rows' }, ...groups.get(site)!.map(c => this.credRow(c))),
      ));
    }

    this.credsBox.replaceChildren(...parts);
  }

  private credRow(c: CredentialRedacted): HTMLElement {
    if (this.pendingCred === c.id) {
      return h('li', { class: 'row row--confirm' },
        h('p', { class: 'confirm-text' }, `Delete the login for ${c.label || c.username}? Agents lose access to it.`),
        h('div', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => { this.pendingCred = null; this.renderCreds(); } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn btn--secondary btn--danger', onclick: () => void this.deleteCred(c.id) }, icon('trash'), 'Delete'),
        ),
      );
    }
    return h('li', { class: 'row' },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, c.label || c.username),
        h('div', { class: 'row-sub mono' }, c.username),
        c.loginUrl ? h('div', { class: 'row-sub mono' }, c.loginUrl) : null,
      ),
      h('span', { class: 'secret mono', 'aria-label': c.hasPassword ? 'Password stored' : 'No password stored' },
        c.hasPassword ? '••••••••' : 'no password'),
      h('div', { class: 'row-actions' },
        h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => this.openForm(c) }, icon('edit'), 'Edit'),
        h('button', {
          type: 'button',
          class: 'icon-btn',
          'aria-label': `Delete login ${c.label || c.username}`,
          onclick: () => { this.pendingCred = c.id; this.renderCreds(); },
        }, icon('trash')),
      ),
    );
  }

  private openForm(c: CredentialRedacted | null): void {
    this.pendingCred = null;
    this.form = { id: c ? c.id : null, error: '' };
    this.renderCreds();
    this.credsBox.querySelector<HTMLInputElement>('#cf-site')?.focus();
  }

  private buildForm(f: CredForm): HTMLElement {
    const editing = f.id !== null;
    const current = editing ? this.creds.find(x => x.id === f.id) : undefined;

    const site = field({ id: 'cf-site', label: 'Site', value: current?.site, placeholder: 'github.com', mono: true, required: true,
      hint: 'The hostname. Subdomains match too.' });
    const label = field({ id: 'cf-label', label: 'Label', value: current?.label, placeholder: 'Work account' });
    const user = field({ id: 'cf-user', label: 'Username', value: current?.username, placeholder: 'name@example.com', mono: true, autocomplete: 'username', required: true });
    const pass = field({ id: 'cf-pass', label: 'Password', type: 'password', autocomplete: 'new-password', required: !editing,
      placeholder: editing ? 'Unchanged' : '',
      hint: editing ? 'Stored passwords are never shown. Leave blank to keep the current one.' : 'Stored encrypted on this machine. Never shown again.' });
    const login = field({ id: 'cf-login', label: 'Login URL', value: current?.loginUrl, placeholder: 'https://github.com/login', mono: true,
      hint: 'Optional. Samen opens this page before filling the form.' });
    const usel = field({ id: 'cf-usel', label: 'Username selector', mono: true, placeholder: editing ? 'Unchanged' : 'input[name=login]' });
    const psel = field({ id: 'cf-psel', label: 'Password selector', mono: true, placeholder: editing ? 'Unchanged' : 'input[type=password]' });
    const ssel = field({ id: 'cf-ssel', label: 'Submit selector', mono: true, placeholder: editing ? 'Unchanged' : 'button[type=submit]' });

    const formError = h('p', { class: 'field-error form-error', role: 'alert' }, f.error);

    const fields = [site, label, user, pass, login];
    const save = async (e: Event) => {
      e.preventDefault();
      for (const x of [...fields, usel, psel, ssel]) x.error.textContent = '';
      formError.textContent = '';
      const siteVal = site.input.value.trim().toLowerCase();
      let bad = false;
      if (!HOST_RE.test(siteVal)) {
        site.error.textContent = 'Enter a hostname such as github.com.';
        bad = true;
      }
      if (!user.input.value.trim() && !editing) {
        user.error.textContent = 'Enter the username.';
        bad = true;
      }
      if (!user.input.value.trim() && editing) {
        user.error.textContent = 'Enter the username.';
        bad = true;
      }
      if (!editing && !pass.input.value) {
        pass.error.textContent = 'Enter the password.';
        bad = true;
      }
      const loginVal = login.input.value.trim();
      if (loginVal) {
        try {
          const u = new URL(loginVal);
          if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
        } catch {
          login.error.textContent = 'Use a full address starting with https://.';
          bad = true;
        }
      }
      if (bad) return;

      const payload: CredentialInput = {
        site: siteVal,
        label: label.input.value.trim(),
        username: user.input.value.trim(),
      };
      if (loginVal) payload.loginUrl = loginVal;
      if (pass.input.value) payload.password = pass.input.value;
      if (usel.input.value.trim()) payload.usernameSelector = usel.input.value.trim();
      if (psel.input.value.trim()) payload.passwordSelector = psel.input.value.trim();
      if (ssel.input.value.trim()) payload.submitSelector = ssel.input.value.trim();

      try {
        if (f.id) await this.api.updateCredential(f.id, payload);
        else await this.api.addCredential({ ...payload, password: pass.input.value });
        this.form = null;
        this.onChange();
        await this.reloadCreds();
      } catch (err) {
        formError.textContent = errorText(err);
      }
    };

    const advanced = h('details', { class: 'advanced' },
      h('summary', { class: 'advanced-sum' }, 'Advanced selectors'),
      h('p', { class: 'field-hint' }, 'Only for pages where the defaults fail. Leave empty to let Samen find the fields.'),
      usel.wrap, psel.wrap, ssel.wrap,
    );

    return h('form', { class: 'cred-form', novalidate: true, onsubmit: save },
      h('div', { class: 'form-grid' },
        site.wrap, label.wrap, user.wrap, pass.wrap, login.wrap,
      ),
      advanced,
      formError,
      h('div', { class: 'row-actions form-actions' },
        h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => { this.form = null; this.renderCreds(); } }, 'Cancel'),
        h('button', { type: 'submit', class: 'btn btn--primary' }, editing ? 'Save changes' : 'Save credential'),
      ),
    );
  }

  private async reloadCreds(): Promise<void> {
    this.creds = await this.api.listCredentials();
    this.renderCreds();
  }

  private async deleteCred(id: string): Promise<void> {
    try {
      await this.api.deleteCredential(id);
      this.pendingCred = null;
      this.onChange();
      await this.reloadCreds();
    } catch (err) {
      this.pendingCred = null;
      this.credsBox.prepend(h('p', { class: 'field-error', role: 'alert' }, errorText(err)));
    }
  }

  // ---- profiles -------------------------------------------------------------

  private renderProfiles(): void {
    const s = this.settings!;
    const head = h('div', { class: 'sec-head' },
      h('div', { class: 'sec-intro' },
        h('h3', { class: 'sec-title', id: 'sec-profiles' }, 'Profiles'),
        h('p', { class: 'sec-desc' }, 'Keeps cookies and logins between sessions, per named profile.'),
      ),
    );
    const toggle = switchRow('Save browser profiles',
      {
        on: 'On. Named profiles keep their data on disk.',
        off: 'Off. Every can starts clean and its data is deleted when it closes.',
      },
      s.persistProfiles,
      next => this.setSetting({ persistProfiles: next }));

    const parts: Node[] = [head, toggle];

    if (this.profiles.length === 0) {
      parts.push(h('p', { class: 'empty-note' }, 'No saved profiles.'));
    } else {
      parts.push(h('ul', { class: 'rows' }, ...this.profiles.map(p => this.profileRow(p))));
    }
    parts.push(this.chromeGroup());
    this.profilesBox.replaceChildren(...parts);
  }

  // ---- your chrome ----------------------------------------------------------

  private chromeGroup(): HTMLElement {
    const s = this.settings!;
    const imported = this.chrome.filter(p => p.imported);
    const kids: Node[] = [
      h('div', { class: 'sub-sec' },
        h('h4', { class: 'sub-title' }, 'Your Chrome'),
        h('p', { class: 'sec-desc' },
          'Copies of your everyday Chrome profiles, so cans can start with your logins and extensions. Samen only reads Chrome. Your profile is never changed.'),
      ),
    ];
    if (this.chromeError) kids.push(h('p', { class: 'field-error', role: 'alert' }, this.chromeError));

    if (!this.chromeAvailable) {
      kids.push(h('p', { class: 'empty-note' }, 'No Chrome profiles found on this computer.'));
      return h('div', { class: 'chrome-group' }, ...kids);
    }
    if (this.chrome.length === 0) {
      kids.push(h('p', { class: 'empty-note' }, 'No Chrome profiles found.'));
    } else {
      kids.push(h('ul', { class: 'rows' }, ...this.chrome.map(p => this.chromeRow(p))));
    }

    // Which copy new cans start from. Clean profile is the default; an explicit profile in a can still wins.
    const current = s.defaultChromeProfile ?? null;
    const options: Array<[string | null, string]> = [[null, 'Clean profile'], ...imported.map(p => [p.dir, p.name] as [string, string])];
    kids.push(h('div', { class: 'theme-row' },
      h('div', { class: 'switch-text' },
        h('span', { class: 'row-title' }, 'New cans start from'),
        h('span', { class: 'row-sub' }, imported.length ? 'Applies to cans opened without a profile.' : 'Import a Chrome profile to use it here.'),
      ),
      h('div', { class: 'seg', role: 'group', 'aria-label': 'New cans start from' },
        ...options.map(([value, label]) => h('button', {
          type: 'button',
          class: 'seg-btn',
          'aria-pressed': (current ?? null) === value ? 'true' : 'false',
          'data-value': value ?? '',
          onclick: async () => {
            if ((this.settings!.defaultChromeProfile ?? null) === value) return;
            await this.setSetting({ defaultChromeProfile: value });
            this.renderProfiles();
          },
        }, label)),
      ),
    ));
    return h('div', { class: 'chrome-group' }, ...kids);
  }

  private chromeRow(p: ChromeProfile): HTMLElement {
    if (this.pendingChrome === p.dir) {
      return h('li', { class: 'row row--confirm' },
        h('p', { class: 'confirm-text' }, `Remove the copy of "${p.name}"? Open cans keep theirs. Your Chrome is not changed.`),
        h('div', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => { this.pendingChrome = null; this.renderProfiles(); } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn btn--secondary btn--danger', onclick: () => void this.runChrome(p.dir, () => this.api.removeChromeProfile(p.dir)) }, icon('trash'), 'Remove'),
        ),
      );
    }
    const busy = this.chromeBusy.has(p.dir);
    const note = !busy && p.imported ? skippedNote(p.skipped) : null;
    let status: string;
    if (busy) status = p.imported ? 'Refreshing. This takes a few seconds.' : 'Importing. This takes a few seconds.';
    else if (p.imported) status = `Imported ${p.importedAt ? ago(p.importedAt) : ''}${p.sizeBytes ? ` · ${bytes(p.sizeBytes)}` : ''}`;
    else status = 'Not imported';

    return h('li', { class: 'row', 'aria-busy': busy ? 'true' : undefined },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, p.name),
        p.email ? h('div', { class: 'row-sub mono' }, p.email) : null,
        h('div', { class: 'row-sub' }, status),
        note ? h('p', { class: 'sec-desc chrome-note' }, note) : null,
      ),
      p.inUse ? h('span', { class: 'badge' }, 'In use') : null,
      h('div', { class: 'row-actions' },
        p.imported
          ? h('button', {
            type: 'button',
            class: 'btn btn--secondary',
            disabled: busy,
            onclick: () => void this.runChrome(p.dir, () => this.api.importChromeProfile(p.dir)),
          }, busy ? 'Refreshing…' : 'Refresh')
          : h('button', {
            type: 'button',
            class: 'btn btn--secondary',
            disabled: busy,
            onclick: () => void this.runChrome(p.dir, () => this.api.importChromeProfile(p.dir)),
          }, busy ? 'Importing…' : 'Import'),
        p.imported
          ? h('button', {
            type: 'button',
            class: 'btn btn--secondary btn--danger',
            disabled: busy || p.inUse,
            title: p.inUse ? 'Close the can using this profile first' : 'Remove the copy',
            onclick: () => { this.pendingChrome = p.dir; this.renderProfiles(); },
          }, 'Remove')
          : null,
      ),
    );
  }

  /** One import, refresh or removal: the row shows a loading state, then the list and the default are reloaded. */
  private async runChrome(dir: string, op: () => Promise<unknown>): Promise<void> {
    this.pendingChrome = null;
    this.chromeError = '';
    this.chromeBusy.add(dir);
    this.renderProfiles();
    try {
      await op();
      const [list, settings] = await Promise.all([this.api.listChromeProfiles(), this.api.getSettings()]);
      this.chrome = list.profiles;
      this.chromeAvailable = list.available;
      this.settings = settings;
      this.onChange();
    } catch (err) {
      this.chromeError = errorText(err);
    } finally {
      this.chromeBusy.delete(dir);
      this.renderProfiles();
    }
  }

  private profileRow(p: ProfileInfo): HTMLElement {
    if (this.pendingProfile === p.name) {
      return h('li', { class: 'row row--confirm' },
        h('p', { class: 'confirm-text' }, `Delete the saved profile "${p.name}"? Its cookies and logins are removed.`),
        h('div', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn btn--secondary', onclick: () => { this.pendingProfile = null; this.renderProfiles(); } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn btn--secondary btn--danger', onclick: () => void this.deleteProfile(p.name) }, icon('trash'), 'Delete'),
        ),
      );
    }
    return h('li', { class: 'row' },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title mono' }, p.name),
        h('div', { class: 'row-sub' }, `${bytes(p.sizeBytes)} · used ${ago(p.updatedAt)}`),
      ),
      p.inUse ? h('span', { class: 'badge' }, 'In use') : null,
      h('div', { class: 'row-actions' },
        h('button', {
          type: 'button',
          class: 'icon-btn',
          'aria-label': `Delete profile ${p.name}`,
          title: p.inUse ? 'Close the can using this profile first' : 'Delete profile',
          disabled: p.inUse,
          onclick: () => { this.pendingProfile = p.name; this.renderProfiles(); },
        }, icon('trash')),
      ),
    );
  }

  private async deleteProfile(name: string): Promise<void> {
    try {
      await this.api.deleteProfile(name);
      this.pendingProfile = null;
      this.profiles = await this.api.listProfiles();
      this.renderProfiles();
    } catch (err) {
      this.pendingProfile = null;
      this.profilesBox.prepend(h('p', { class: 'field-error', role: 'alert' }, errorText(err)));
    }
  }

  // ---- general --------------------------------------------------------------

  private renderGeneral(): void {
    const s = this.settings!;
    const d = this.daemon();
    const maxInput = field({ id: 'gen-max', label: 'Max cans', type: 'number', value: String(s.maxBoxes),
      hint: 'Cans open at once. Past this, new cans are refused.' });
    maxInput.input.min = '1';
    maxInput.input.max = '64';
    maxInput.input.step = '1';
    maxInput.input.inputMode = 'numeric';
    const commitMax = async () => {
      const n = Number(maxInput.input.value);
      maxInput.error.textContent = '';
      if (!Number.isInteger(n) || n < 1 || n > 64) {
        maxInput.error.textContent = 'Enter a whole number from 1 to 64.';
        return;
      }
      if (n === this.settings!.maxBoxes) return;
      await this.setSetting({ maxBoxes: n });
    };
    maxInput.input.addEventListener('change', () => void commitMax());

    this.generalBox.replaceChildren(
      h('div', { class: 'sec-head' },
        h('div', { class: 'sec-intro' },
          h('h3', { class: 'sec-title', id: 'sec-general' }, 'General'),
        ),
      ),
      themeRow(),
      switchRow('Headless',
        { on: 'Cans run without a visible window.', off: 'Cans open in a visible window.' },
        s.headless,
        next => this.setSetting({ headless: next })),
      maxInput.wrap,
      h('p', { class: d.connected ? 'status-line is-on' : 'status-line' }, d.connected
        ? `Daemon running on port ${d.port ?? '?'}.`
        : 'Daemon not running.'),
      h('div', { class: 'sub-sec' },
        h('h4', { class: 'sub-title' }, 'Connect an agent'),
        h('p', { class: 'sec-desc' }, 'Add this to your MCP client config. Restart the client to pick it up.'),
        mcpBlock(this.mcp),
      ),
    );
  }

  /** Saves one change. Controls already show it, so nothing is rebuilt (a rebuild would cut their animation). */
  private async setSetting(p: Partial<Settings>): Promise<boolean> {
    try {
      this.settings = await this.api.updateSettings(p);
      this.onChange();
      return true;
    } catch (err) {
      this.generalBox.prepend(h('p', { class: 'field-error', role: 'alert' }, errorText(err)));
      return false;
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong. Try again.';
}
