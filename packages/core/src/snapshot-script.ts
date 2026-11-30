/**
 * In-page engine. This function is serialized with `Function.prototype.toString()` and injected into
 * every document (via Page.addScriptToEvaluateOnNewDocument and lazily by each evaluate). It must be
 * self-contained: no references to module scope. It returns the singleton `window.__samen`.
 */
export function installSamen(): any {
  const w = window as any;
  if (w.__samen) return w.__samen;

  const ATTR = 'data-samen-ref';
  const SKIP_TAGS: Record<string, true> = {
    SCRIPT: true,
    STYLE: true,
    NOSCRIPT: true,
    TEMPLATE: true,
    HEAD: true,
    META: true,
    LINK: true,
    TITLE: true,
    SVG: true,
    CANVAS: true,
  };
  const BLOCK_DISPLAY: Record<string, true> = {
    block: true,
    flex: true,
    grid: true,
    'flow-root': true,
    'list-item': true,
    table: true,
    'table-row': true,
    'table-cell': true,
    'table-caption': true,
    'table-row-group': true,
    'table-header-group': true,
    'table-footer-group': true,
    '-webkit-box': true,
  };
  const LABEL_SKIP: Record<string, true> = {
    SELECT: true,
    OPTION: true,
    INPUT: true,
    TEXTAREA: true,
    BUTTON: true,
    SCRIPT: true,
    STYLE: true,
  };
  const INTERACTIVE_TAGS: Record<string, true> = { A: true, BUTTON: true, SELECT: true, TEXTAREA: true, SUMMARY: true };
  const INTERACTIVE_ROLES: Record<string, true> = {
    button: true,
    link: true,
    checkbox: true,
    radio: true,
    tab: true,
    menuitem: true,
    option: true,
    switch: true,
    textbox: true,
    combobox: true,
  };
  const HEADING = /^H[1-6]$/;
  const LABELABLE: Record<string, true> = {
    BUTTON: true,
    INPUT: true,
    SELECT: true,
    TEXTAREA: true,
    METER: true,
    OUTPUT: true,
    PROGRESS: true,
  };

  // Empty input (most attribute reads are null) returns before the regex runs.
  const clean = (s: string): string => (s ? s.replace(/\s+/g, ' ').trim() : '');
  const esc = (s: string): string => s.replace(/"/g, "'");

  // Refs are numbered per top-level document, so iframes share one counter with the top frame.
  function rootState(): any {
    try {
      const t = window.top as any;
      if (t && t.__samen) return t.__samen;
    } catch {
      // cross-origin top: fall through
    }
    return S;
  }

  /**
   * Ref attributes written during one snapshot walk. They are applied after the walk: a setAttribute between two
   * layout reads makes each later read force a new style or layout pass (measured ~55 ms on a 3k-node page).
   */
  let pendingRefs: Array<[any, string]> | null = null;
  /** label[for] of the document by id, built once per snapshot (see labelOf). */
  let forLabels: Map<string, any> | null = null;

  function refOf(el: any): number {
    const existing = el.getAttribute(ATTR);
    if (existing) return Number(existing);
    const root = rootState();
    root.counter += 1;
    if (pendingRefs) pendingRefs.push([el, String(root.counter)]);
    else el.setAttribute(ATTR, String(root.counter));
    return root.counter;
  }

  function styleOf(el: any): any {
    const win = el.ownerDocument.defaultView || window;
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || cs.opacity === '0') {
      return null;
    }
    if (cs.display === 'contents') return cs;
    // checkVisibility is ~2.5x cheaper than getClientRects on large pages and gives the same answer for a box-less element.
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility()) return null;
    } else if (el.getClientRects().length === 0) {
      return null;
    }
    return cs;
  }

  function visibleEl(el: any): boolean {
    return styleOf(el) !== null;
  }

  /**
   * Same answer as el.matches(BASE_INTERACTIVE) for HTML elements, without a selector match per element (that match
   * was the largest cost of the walk on a 3k-node page). Tags and role values are looked up in maps; the type test
   * uses the element's own (normalised) type.
   */
  function isInteractive(el: any): boolean {
    const tag = el.tagName;
    if (INTERACTIVE_TAGS[tag] === true) return true;
    if (tag === 'INPUT' && el.type !== 'hidden') return true;
    const role = el.getAttribute('role');
    if (role !== null && INTERACTIVE_ROLES[role] === true) return true;
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0) return true;
    const ce = el.getAttribute('contenteditable');
    if (ce !== null && ce !== 'false') return true;
    return el.hasAttribute('onclick') || typeof el.onclick === 'function';
  }

  function textOf(el: any): string {
    return clean(el.innerText || el.textContent || '');
  }

  /** A label's own text, without the text of the controls and options inside it. */
  function labelText(label: any): string {
    let s = '';
    const walk = (n: any): void => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) s += ' ' + c.data;
        else if (c.nodeType === 1 && !LABEL_SKIP[String(c.tagName).toUpperCase()]) walk(c);
      }
    };
    walk(label);
    return clean(s);
  }

  function roleOf(el: any): string {
    const attrRole = el.getAttribute('role');
    const explicit = attrRole ? clean(attrRole).split(' ')[0] : '';
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'range') return 'slider';
      if (t === 'file') return 'file';
      return 'textbox';
    }
    if (el.getAttribute('contenteditable') !== null) return 'textbox';
    return 'clickable';
  }

  /**
   * The first label of a labelable control, the same answer as el.labels[0] for the usual markup (a wrapping label,
   * or label[for] with the control's id). el.labels scans every label of the document on each read, which cost
   * ~30 ms on a 3k-node page.
   */
  function labelOf(el: any): any {
    const wrap = el.closest('label');
    if (wrap) return wrap;
    if (!el.id) return null;
    const root = el.getRootNode();
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    if (root !== document) {
      try {
        return root.querySelector('label[for="' + String(el.id).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]');
      } catch {
        return null;
      }
    }
    if (!forLabels) {
      forLabels = new Map();
      for (const l of document.querySelectorAll('label[for]')) {
        if (!forLabels.has((l as any).htmlFor)) forLabels.set((l as any).htmlFor, l);
      }
    }
    return forLabels.get(el.id) ?? null;
  }

  function nameOf(el: any): string {
    const al = clean(el.getAttribute('aria-label') || '');
    if (al) return al.slice(0, 80);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const root = el.getRootNode();
      const parts = lb
        .split(/\s+/)
        .map((id: string) => {
          const t = root.getElementById ? root.getElementById(id) : null;
          return t ? textOf(t) : '';
        })
        .filter(Boolean)
        .join(' ');
      if (clean(parts)) return clean(parts).slice(0, 80);
    }
    if (LABELABLE[el.tagName]) {
      const lab = labelOf(el);
      if (lab) {
        const t = labelText(lab);
        if (t) return t.slice(0, 80);
      }
    }
    for (const attr of ['placeholder', 'alt', 'title']) {
      const v = clean(el.getAttribute(attr) || '');
      if (v) return v.slice(0, 80);
    }
    if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type) && el.value) {
      return clean(el.value).slice(0, 80);
    }
    return textOf(el).slice(0, 80);
  }

  function hrefOf(el: any): string {
    const h = el.getAttribute('href');
    if (!h) return '';
    // The anchor's own URL parts (already parsed by Chrome) give the same answer as new URL(h, baseURI), and avoid a
    // URL parse per link (about 9 ms on a 3k-node page).
    try {
      if (el.origin === location.origin && el.origin !== 'null') return (el.pathname + el.search + el.hash).slice(0, 200);
      return String(el.href).slice(0, 200);
    } catch {
      return h.slice(0, 200);
    }
  }

  function describe(el: any): string | null {
    const role = roleOf(el);
    const ref = refOf(el);
    let line = `[${ref}] ${role}`;
    const name = nameOf(el);
    if (name) line += ` "${esc(name)}"`;
    if (el.tagName === 'A') {
      const href = hrefOf(el);
      if (href) line += ` -> ${href}`;
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.type === 'checkbox' || el.type === 'radio') {
        if (el.checked) line += ' checked';
      } else if (role === 'textbox' || role === 'slider') {
        let v = String(el.value ?? '');
        if (el.type === 'password') v = v ? '••••' : '';
        line += ` value="${esc(v.slice(0, 200))}"`;
      }
    } else if (el.tagName === 'SELECT') {
      line += ` value="${esc(String(el.value ?? '').slice(0, 200))}"`;
    } else if (role === 'checkbox' || role === 'radio') {
      if (el.getAttribute('aria-checked') === 'true') line += ' checked';
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' disabled';
    return line;
  }

  function snapshot(maxChars: number): string {
    pendingRefs = [];
    forLabels = null;
    try {
      return snapshotWalk(maxChars);
    } finally {
      const batch = pendingRefs;
      pendingRefs = null;
      forLabels = null;
      for (const [el, v] of batch) el.setAttribute(ATTR, v);
    }
  }

  function snapshotWalk(maxChars: number): string {
    const out: string[] = [];
    let buf = '';
    let hDepth = 0;
    // > 0 while inside a label that wraps a control: its text is already the control's name.
    let noText = 0;
    const flush = (): void => {
      const t = clean(buf);
      buf = '';
      if (t) out.push((hDepth > 0 ? '# ' : '') + t);
    };
    const visit = (node: any): void => {
      if (node.nodeType === 3) {
        if (noText === 0) buf += ' ' + node.data;
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = String(el.tagName).toUpperCase();
      if (SKIP_TAGS[tag]) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      const cs = styleOf(el);
      if (!cs) return;
      if (tag === 'IFRAME') {
        try {
          const d = el.contentDocument;
          if (d && d.body) {
            flush();
            visit(d.body);
            flush();
          }
        } catch {
          // cross-origin frame: skip
        }
        return;
      }
      if (tag === 'BR') {
        flush();
        return;
      }
      if (isInteractive(el)) {
        flush();
        const line = describe(el);
        if (line) out.push(line);
        return;
      }
      const heading = HEADING.test(tag);
      const block = !!BLOCK_DISPLAY[cs.display];
      if (heading || block) flush();
      if (heading) hDepth += 1;
      const wrapsControl = tag === 'LABEL' && el.querySelector('input, select, textarea, button');
      if (wrapsControl) noText += 1;
      if (tag === 'SLOT' && typeof el.assignedNodes === 'function') {
        const assigned = el.assignedNodes({ flatten: true });
        const kids = assigned.length ? assigned : el.childNodes;
        for (const k of kids) visit(k);
      } else if (el.shadowRoot) {
        for (const k of el.shadowRoot.childNodes) visit(k);
      } else {
        for (const k of el.childNodes) visit(k);
      }
      if (wrapsControl) noText -= 1;
      if (heading) {
        flush();
        hDepth -= 1;
      } else if (block) {
        flush();
      }
    };
    visit(document.body || document.documentElement);
    flush();
    let text = [`Page: ${document.title} — ${location.href}`, ...out].join('\n');
    if (text.length > maxChars) {
      const extra = text.length - maxChars;
      text = text.slice(0, maxChars) + `\n… (truncated, ${extra} more chars)`;
    }
    return text;
  }

  /** Breadth-first-ish search for the first match, descending into open shadow roots and same-origin iframes. */
  function deepFirst(root: any, sel: string): any {
    let el: any = null;
    try {
      el = root.querySelector(sel);
    } catch {
      return null;
    }
    if (el) return el;
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) {
        const f = deepFirst(host.shadowRoot, sel);
        if (f) return f;
      }
      if (host.tagName === 'IFRAME') {
        try {
          const d = host.contentDocument;
          if (d) {
            const f = deepFirst(d, sel);
            if (f) return f;
          }
        } catch {
          // cross-origin
        }
      }
    }
    return null;
  }

  function deepAll(root: any, sel: string, out: any[] = []): any[] {
    try {
      for (const el of root.querySelectorAll(sel)) out.push(el);
    } catch {
      return out;
    }
    for (const host of root.querySelectorAll('*')) {
      if (host.shadowRoot) deepAll(host.shadowRoot, sel, out);
      if (host.tagName === 'IFRAME') {
        try {
          const d = host.contentDocument;
          if (d) deepAll(d, sel, out);
        } catch {
          // cross-origin
        }
      }
    }
    return out;
  }

  /** Resolve a ref (number or digit string) or a CSS selector to an element. */
  function resolve(target: any): any {
    if (target === null || target === undefined) return null;
    const s = String(target).trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) return deepFirst(document, `[${ATTR}="${s}"]`);
    return deepFirst(document, s);
  }

  function deepFromPoint(doc: any, x: number, y: number): any {
    let e = doc.elementFromPoint(x, y);
    while (e && e.shadowRoot) {
      const inner = e.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === e) break;
      e = inner;
    }
    return e;
  }

  function containsDeep(anc: any, node: any): boolean {
    let n = node;
    while (n) {
      if (n === anc) return true;
      n = n.parentNode || n.host || null;
    }
    return false;
  }

  /** Scroll the element into view and return its top-level viewport point plus covered/offscreen flags. */
  function point(target: any): any {
    const el = resolve(target);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const lx = r.left + r.width / 2;
    const ly = r.top + r.height / 2;
    let x = lx;
    let y = ly;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window.top && win.frameElement) {
      const fe = win.frameElement;
      const fr = fe.getBoundingClientRect();
      x += fr.left + fe.clientLeft;
      y += fr.top + fe.clientTop;
      win = win.parent;
    }
    const offscreen = x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight;
    const hit = deepFromPoint(el.ownerDocument, lx, ly);
    const covered = !hit || !containsDeep(el, hit);
    // True when a click here may start a navigation through its default action: inside a link, a form or a label.
    const nav = !!el.closest && !!el.closest('a[href], form, label');
    return { x, y, covered, offscreen, nav };
  }

  function viewport(): any {
    return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
  }

  function jsClick(target: any): boolean {
    const el = resolve(target);
    if (!el) return false;
    el.click();
    return true;
  }

  function prepareInput(target: any, clear: boolean): boolean {
    const el = resolve(target);
    if (!el) return false;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    el.focus();
    if (clear) {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        el.select();
      } else if (el.isContentEditable) {
        const doc = el.ownerDocument;
        const range = doc.createRange();
        range.selectNodeContents(el);
        const sel = doc.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    return true;
  }

  /** The focused element, looking through open shadow roots. */
  function deepActive(): any {
    let a: any = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  /** Blur whatever has focus, so text inserted next goes nowhere, and return the reason. */
  function blurActive(reason: string): string {
    const a: any = document.activeElement;
    if (a && typeof a.blur === 'function') a.blur();
    return reason;
  }

  /**
   * Focus a field for typing, for the pipelined type action. Returns 'ok', 'missing' or 'unfocusable'. Anything but
   * 'ok' blurs the page first: the caller sends Input.insertText right behind this call, and it must not reach
   * whatever element had focus before.
   */
  function prepareTyping(target: any, clear: boolean): string {
    let el: any = null;
    try {
      el = resolve(target);
    } catch {
      el = null;
    }
    if (!el) return blurActive('missing');
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    el.focus();
    if (deepActive() !== el) return blurActive('unfocusable');
    if (clear) {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        el.select();
      } else if (el.isContentEditable) {
        const doc = el.ownerDocument;
        const range = doc.createRange();
        range.selectNodeContents(el);
        const sel = doc.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    return 'ok';
  }

  /** Set a value through the native setter and dispatch input + change so frameworks see it. */
  function fill(target: any, value: string): boolean {
    const el = resolve(target);
    if (!el) return false;
    el.focus();
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function selectOption(target: any, value: string): any {
    const el = resolve(target);
    if (!el || el.tagName !== 'SELECT') throw new Error('No <select> matches that target');
    const want = String(value).trim();
    const opts = Array.from(el.options) as any[];
    const opt = opts.find((o) => o.value === want) || opts.find((o) => clean(o.text) === want);
    if (!opt) throw new Error(`No option "${want}" in that select`);
    opt.selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { value: el.value, text: clean(opt.text) };
  }

  function hasVisible(selector: string): boolean {
    return deepAll(document, selector).some(visibleEl);
  }

  /**
   * Resolves true once `text` (visible innerText) and/or a visible `selector` match, false after timeoutMs.
   * Driven by a MutationObserver, so no polling.
   */
  function waitFor(text: string | null, selector: string | null, timeoutMs: number): Promise<boolean> {
    return new Promise((resolveP) => {
      let done = false;
      const matches = (): boolean => {
        if (selector && !deepAll(document, selector).some(visibleEl)) return false;
        if (text && !((document.body && document.body.innerText) || '').includes(text)) return false;
        return true;
      };
      const finish = (v: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        observer.disconnect();
        resolveP(v);
      };
      const check = (): void => {
        if (!done && matches()) finish(true);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
      const timer = setTimeout(() => finish(false), timeoutMs);
      check();
    });
  }

  // ---- login helpers ----

  function isEmailish(i: any): boolean {
    const ac = String(i.getAttribute('autocomplete') || '').toLowerCase();
    return i.type === 'email' || ac.includes('username') || ac.includes('email');
  }

  function isUserField(i: any): boolean {
    if (i.disabled || i.readOnly) return false;
    const t = String(i.type || 'text').toLowerCase();
    return t === 'text' || t === 'email' || t === 'tel' || isEmailish(i);
  }

  /** Username: the nearest visible candidate before the password field; else the first email-like field. */
  function findField(kind: string, selector: string | null, passRef: any): number | null {
    if (selector) {
      const el = resolve(selector);
      return el ? refOf(el) : null;
    }
    if (kind === 'password') {
      const el = deepAll(document, 'input[type=password]').find(visibleEl);
      return el ? refOf(el) : null;
    }
    const pass = passRef !== null && passRef !== undefined ? resolve(passRef) : null;
    const cands = deepAll(document, 'input').filter((i: any) => isUserField(i) && visibleEl(i));
    let pick: any = null;
    if (pass) {
      const before = cands.filter((c: any) => c.compareDocumentPosition(pass) & 4);
      pick = before.length ? before[before.length - 1] : cands[0] || null;
    } else {
      pick = cands.find(isEmailish) || cands[0] || null;
    }
    return pick ? refOf(pick) : null;
  }

  /** Submit control: explicit selector, else a submit button in the field's form, else a button with a next/login label. */
  function findSubmit(selector: string | null, fieldRef: any): number | null {
    if (selector) {
      const el = resolve(selector);
      return el ? refOf(el) : null;
    }
    const field = fieldRef !== null && fieldRef !== undefined ? resolve(fieldRef) : null;
    const form = field ? field.form || field.closest('form') : null;
    const scope: any = form || document;
    const btns = Array.from(
      scope.querySelectorAll('button, input[type=submit], input[type=image], [role=button]'),
    ).filter((b: any) => !b.disabled && visibleEl(b)) as any[];
    const isSubmit = (b: any): boolean =>
      b.tagName === 'INPUT'
        ? b.type === 'submit' || b.type === 'image'
        : b.tagName === 'BUTTON' && String(b.getAttribute('type') || 'submit').toLowerCase() === 'submit';
    let pick = btns.find(isSubmit) || null;
    if (!pick) {
      pick =
        btns.find((b: any) => /^\s*(next|continue|log\s?in|sign\s?in|submit|verify|go)\b/i.test(textOf(b) || b.value || '')) ||
        null;
    }
    return pick ? refOf(pick) : null;
  }

  const S: any = {
    counter: 0,
    snapshot,
    resolve,
    point,
    viewport,
    jsClick,
    prepareInput,
    prepareTyping,
    fill,
    selectOption,
    hasVisible,
    waitFor,
    findField,
    findSubmit,
  };
  w.__samen = S;
  return S;
}

/** Source of an expression that evaluates to the in-page engine (`window.__samen`, installed if missing). */
export const SNAPSHOT_SCRIPT: string = `(${installSamen.toString()})()`;

/** Statement form for Page.addScriptToEvaluateOnNewDocument. */
export const SNAPSHOT_STATEMENT: string = `${installSamen.toString()}\ninstallSamen();`;
