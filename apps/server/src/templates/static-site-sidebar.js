/* global globalThis, document, location, addEventListener, sessionStorage */
// Runs at the top of an exported page. The export adds one call below with
// the titles and addresses of its pages, so that they are written once and
// not into every page. Text is only ever set as text, never as HTML.
globalThis.showSidebar = (root, others) => {
  'use strict';

  const make = (name, properties = {}, ...children) => {
    const element = Object.assign(document.createElement(name), properties);
    element.append(...children);
    return element;
  };
  // The outlines of the icons that the app shows for the views.
  const outlines = {
    arrow: 'm9 18 6-6-6-6',
    lines: 'M4 6h16M4 12h16M4 18h16',
    table: 'M12 3v18M3 3h18v18H3zM3 9h18M3 15h18',
    list: 'M3 5h.01M3 12h.01M3 19h.01M8 5h13M8 12h13M8 19h13',
    board: 'M3 3h18v18H3zM8 7v7M12 7v4M16 7v9',
    gallery: 'M7 3h14v14H7zM3 7v14h14M7 14l4-4 6 7',
    calendar: 'M8 2v4M16 2v4M3 4h18v18H3zM3 10h18',
    timeline: 'M10 6h8M12 16h6M3 3v18h18M8 11h7',
    canvas: 'M9 2h6v6H9zM2 16h6v6H2zM16 16h6v6h-6zM5 16v-4h14v4M12 12V8',
  };
  const icon = (name) => {
    const space = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(space, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', `side-icon side-${name}`);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(space, 'path');
    path.setAttribute('d', outlines[name] ?? outlines.table);
    svg.append(path);
    return svg;
  };

  const { base = '', current } = document.body.dataset;

  // Remembered for this tab and this export. Some browsers refuse to for a
  // page opened from a disk, and then only the way to the page is open.
  const key = `sidebar:${new URL(`${base}index.html`, location.href).href}`;
  const load = () => {
    try {
      return JSON.parse(sessionStorage.getItem(key)) ?? {};
    } catch {
      return {};
    }
  };
  const remembered = load();
  const opened = new Map(Object.entries(remembered.opened ?? {}));
  const save = (scroll) => {
    try {
      sessionStorage.setItem(
        key,
        JSON.stringify({ opened: Object.fromEntries(opened), scroll })
      );
    } catch {
      // It works without.
    }
  };

  const holdsCurrent = (item) =>
    item.path === current || (item.children ?? []).some(holdsCurrent);
  const viewLinks = [];

  const drawView = (item, view, index) => {
    const link = make(
      'a',
      { className: 'side-row', href: `${base}${item.path}#view=${index}` },
      icon(view.layout),
      make('span', { className: 'side-name', textContent: view.name })
    );
    if (item.path === current) viewLinks.push(link);
    return make('li', {}, link);
  };

  const drawItem = (item, isTop) => {
    const link = make(
      'a',
      { className: 'side-link', href: base + item.path },
      make('span', { className: 'side-name', textContent: item.name })
    );
    const avatar = make('span', {
      className: `avatar avatar-${item.kind}`,
      textContent: [...item.name.trimStart()][0] ?? '?',
      ariaHidden: 'true',
    });
    const row = make('div', { className: 'side-row' });
    if (item.path === current) {
      row.classList.add('side-current');
      link.setAttribute('aria-current', 'page');
    }
    const line = make('li', {}, row);
    if (!item.children?.length && !item.views?.length) {
      row.append(avatar, link);
      return line;
    }

    const toggle = make(
      'button',
      { type: 'button', className: 'side-toggle' },
      avatar,
      icon('arrow')
    );
    row.append(toggle, link);
    let list = null;
    // A branch is only drawn once somebody looks into it.
    const setOpen = (isOpen) => {
      if (isOpen && !list) {
        list = make(
          'ul',
          {},
          ...(item.views ?? []).map((view, index) =>
            drawView(item, view, index)
          ),
          ...(item.children ?? []).map((child) => drawItem(child, false))
        );
        line.append(list);
      }
      if (list) list.hidden = !isOpen;
      row.classList.toggle('side-open', isOpen);
      toggle.setAttribute('aria-expanded', String(isOpen));
      toggle.setAttribute(
        'aria-label',
        `${isOpen ? 'Collapse' : 'Expand'} ${item.name}`
      );
    };
    toggle.onclick = () => {
      const isOpen = toggle.getAttribute('aria-expanded') !== 'true';
      opened.set(item.path, isOpen);
      setOpen(isOpen);
      markView();
    };
    setOpen(
      (item.children ?? []).some(holdsCurrent) ||
        (opened.get(item.path) ?? isTop)
    );
    return line;
  };

  const markView = () => {
    const index = Number(/^#view=(\d+)$/.exec(location.hash)?.[1] ?? 0);
    viewLinks.forEach((link, at) =>
      link.classList.toggle('side-current', at === index)
    );
  };

  const nav = make(
    'nav',
    { id: 'sidebar', ariaLabel: 'Pages' },
    make('ul', {}, drawItem(root, true))
  );
  if (others.length)
    nav.append(
      make('p', {
        className: 'side-heading',
        textContent: 'Databases shown on these pages',
      }),
      make('ul', {}, ...others.map((item) => drawItem(item, false)))
    );
  /** The items from the top of the export down to the current one. */
  const wayTo = (item) => {
    if (item.path === current) return [item];
    for (const child of item.children ?? []) {
      const way = wayTo(child);
      if (way) return [item, ...way];
    }
    return null;
  };
  const way =
    wayTo(root) ??
    others.reduce((found, item) => {
      const inside = found ?? wayTo(item);
      return found ?? (inside && [root, ...inside]);
    }, null);
  // The rest of the page is not there yet.
  document.addEventListener('DOMContentLoaded', () => {
    const own = new URL(location.href).pathname;
    document.querySelector('.trail')?.prepend(
      ...(way ?? []).flatMap(({ path, name }) => {
        const link = make('a', { href: base + path, textContent: name });
        return link.pathname === own ? [] : [make('li', {}, link)];
      })
    );
  });

  // Only narrow windows show this button.
  const menu = make(
    'button',
    { type: 'button', className: 'side-menu', ariaLabel: 'Pages' },
    icon('lines')
  );
  menu.setAttribute('aria-controls', nav.id);
  const setMenu = (isOpen) => {
    document.body.classList.toggle('menu-open', isOpen);
    menu.setAttribute('aria-expanded', String(isOpen));
  };
  menu.onclick = () => setMenu(!document.body.classList.contains('menu-open'));
  addEventListener('keydown', (event) => {
    if (
      event.key !== 'Escape' ||
      !document.body.classList.contains('menu-open')
    )
      return;
    setMenu(false);
    menu.focus();
  });
  setMenu(false);

  document.body.classList.add('has-sidebar');
  document.body.prepend(menu, nav);
  nav.scrollTop = remembered.scroll ?? 0;
  nav
    .querySelector('div.side-current')
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  markView();
  addEventListener('hashchange', () => {
    markView();
    setMenu(false);
  });
  addEventListener('pagehide', () => save(nav.scrollTop));
};
