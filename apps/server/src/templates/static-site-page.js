/* global document, location, HTMLDetailsElement, addEventListener */
// Runs in an exported page. The page can be read in full without it: it adds
// tabs, filters, sorting and search to what the page already holds, and knows
// nothing beyond that. Text is only ever set as text, never as HTML.
(() => {
  'use strict';

  const make = (name, properties = {}, ...children) => {
    const element = Object.assign(document.createElement(name), properties);
    element.append(...children);
    return element;
  };

  const collator = new Intl.Collator(undefined, { numeric: true });
  const fold = (text) => text.normalize('NFKC').toLowerCase();

  const choiceTypes = new Set([
    'select',
    'multi_select',
    'collaborator',
    'created_by',
    'updated_by',
    'relation',
  ]);
  const emptyChecks = [
    ['empty', 'is empty'],
    ['filled', 'is not empty'],
  ];
  const checksOf = (type) => {
    if (type === 'boolean')
      return [
        ['checked', 'is checked'],
        ['unchecked', 'is not checked'],
      ];
    if (choiceTypes.has(type))
      return [['has', 'is'], ['hasNot', 'is not'], ...emptyChecks];
    if (type === 'number')
      return [['equal', '='], ['least', '≥'], ['most', '≤'], ...emptyChecks];
    if (type === 'date' || type === 'created_at' || type === 'updated_at')
      return [
        ['equal', 'is'],
        ['least', 'is on or after'],
        ['most', 'is on or before'],
        ...emptyChecks,
      ];
    return [
      ['contains', 'contains'],
      ['lacks', 'does not contain'],
      ...emptyChecks,
    ];
  };
  const needsNoValue = new Set(['empty', 'filled', 'checked', 'unchecked']);

  const localDay = (iso) => {
    const time = new Date(iso);
    const pad = (value) => String(value).padStart(2, '0');
    return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
  };

  for (const time of document.querySelectorAll('time[data-day]')) {
    const [year, month, day] = time.dateTime.split('-').map(Number);
    time.textContent = new Date(year, month - 1, day).toLocaleDateString();
  }
  for (const time of document.querySelectorAll('time[data-time]')) {
    const value = new Date(time.dateTime);
    time.textContent = `${value.toLocaleDateString()} ${value.toLocaleTimeString()}`;
  }

  const readValue = (item, fieldId) => {
    const cell = item.querySelector(`[data-field="${fieldId}"]`);
    return {
      key: cell?.dataset.key ?? '',
      choices: [...(cell?.querySelectorAll('[data-choice]') ?? [])].map(
        (choice) => choice.textContent
      ),
    };
  };

  const matches = (item, { field, check, value }) => {
    const { key, choices } = readValue(item, field.id);
    if (check === 'checked') return key === '1';
    if (check === 'unchecked') return key !== '1';
    const isEmpty = choiceTypes.has(field.type) ? !choices.length : key === '';
    if (check === 'empty') return isEmpty;
    if (check === 'filled') return !isEmpty;
    // A condition somebody has not finished does not hide anything yet.
    if (value === '') return true;
    if (check === 'has') return choices.includes(value);
    if (check === 'hasNot') return !choices.includes(value);
    if (check === 'contains') return fold(key).includes(fold(value));
    if (check === 'lacks') return !fold(key).includes(fold(value));
    if (isEmpty) return false;
    const [left, right] =
      field.type === 'number'
        ? [Number(key), Number(value)]
        : [field.type === 'date' ? key : localDay(key), value];
    if (check === 'least') return left >= right;
    if (check === 'most') return left <= right;
    return left === right;
  };

  const setUpView = (view) => {
    const fields = JSON.parse(view.dataset.fields);
    const lists = [...view.querySelectorAll('[data-rows]')].map((list) => ({
      list,
      items: [...list.children],
    }));
    const items = lists.flatMap((entry) => entry.items);
    const total = new Set(items.map((item) => item.dataset.row)).size;
    const texts = new Map();
    const textOf = (item) => {
      if (!texts.has(item)) texts.set(item, fold(item.textContent));
      return texts.get(item);
    };

    let conditions = [];
    let sort = null;
    const search = make('input', { type: 'search', placeholder: 'Search' });
    search.setAttribute('aria-label', 'Search');
    const sorting = make('select');
    sorting.setAttribute('aria-label', 'Sort');
    const addFilter = make('button', { type: 'button' }, 'Filter');
    const reset = make('button', { type: 'button', hidden: true }, 'Reset');
    const tools = make('div', { className: 'tools' }, search, sorting);
    tools.append(addFilter, reset);
    const bar = make('div', { className: 'conditions', hidden: true });
    const count = make('p', { className: 'count' });
    count.setAttribute('role', 'status');

    const heads = [...view.querySelectorAll('thead th')].map((th, index) => {
      const button = make('button', { type: 'button' }, th.textContent);
      button.title = th.textContent;
      th.replaceChildren(button);
      button.onclick = () => {
        const { id } = fields[index];
        const isSorted = sort?.id === id;
        // Up, down, and back to the order of the view.
        sort =
          isSorted && sort.down ? null : { id, down: isSorted && !sort.down };
        update();
      };
      return { th, button, name: th.textContent, id: fields[index].id };
    });

    sorting.append(make('option', { value: '' }, 'Sort: as in the view'));
    for (const { id, name } of fields)
      for (const down of [false, true])
        sorting.append(
          make(
            'option',
            { value: `${down ? '-' : '+'}${id}` },
            `Sort: ${name} ${down ? '↓' : '↑'}`
          )
        );
    sorting.onchange = () => {
      const { value } = sorting;
      sort = value ? { id: value.slice(1), down: value[0] === '-' } : null;
      update();
    };

    const compare = (left, right) => {
      const { type } = fields.find(({ id }) => id === sort.id);
      const a = readValue(left, sort.id).key;
      const b = readValue(right, sort.id).key;
      // What has no value goes last either way.
      if (a === '' || b === '') return (a === '') - (b === '');
      const order =
        type === 'number' || type === 'boolean'
          ? Number(a) - Number(b)
          : collator.compare(a, b);
      return sort.down ? -order : order;
    };

    const update = () => {
      const words = fold(search.value).split(/\s+/).filter(Boolean);
      const shown = new Set();
      for (const { list, items: own } of lists) {
        let visible = 0;
        for (const item of own) {
          const fits =
            words.every((word) => textOf(item).includes(word)) &&
            conditions.every((condition) => matches(item, condition));
          item.hidden = !fits;
          if (!fits) continue;
          visible++;
          shown.add(item.dataset.row);
        }
        list.append(...(sort ? [...own].sort(compare) : own));
        const lane = list.parentElement.querySelector('[data-count]');
        if (lane) lane.textContent = visible.toLocaleString();
      }
      for (const { th, button, name, id } of heads) {
        const isSorted = sort?.id === id;
        button.textContent = name + (isSorted ? (sort.down ? ' ↓' : ' ↑') : '');
        if (isSorted)
          th.setAttribute('aria-sort', sort.down ? 'descending' : 'ascending');
        else th.removeAttribute('aria-sort');
      }
      sorting.value = sort ? `${sort.down ? '-' : '+'}${sort.id}` : '';
      const isChanged = Boolean(sort || conditions.length || words.length);
      reset.hidden = !isChanged;
      count.textContent =
        shown.size === total
          ? `${total.toLocaleString()} rows`
          : `${shown.size.toLocaleString()} of ${total.toLocaleString()} rows`;
    };

    const drawConditions = () => {
      bar.hidden = !conditions.length;
      bar.replaceChildren(
        ...conditions.map((condition) => {
          const redraw = () => {
            drawConditions();
            update();
          };
          const pickField = make(
            'select',
            {},
            ...fields.map(({ id, name }) => make('option', { value: id }, name))
          );
          pickField.setAttribute('aria-label', 'Field');
          pickField.value = condition.field.id;
          pickField.onchange = () => {
            condition.field = fields.find(({ id }) => id === pickField.value);
            condition.check = checksOf(condition.field.type)[0][0];
            condition.value = '';
            redraw();
          };
          const pickCheck = make(
            'select',
            {},
            ...checksOf(condition.field.type).map(([value, name]) =>
              make('option', { value }, name)
            )
          );
          pickCheck.setAttribute('aria-label', 'Condition');
          pickCheck.value = condition.check;
          pickCheck.onchange = () => {
            condition.check = pickCheck.value;
            redraw();
          };
          const remove = make('button', { type: 'button' }, '×');
          remove.setAttribute('aria-label', 'Remove filter');
          remove.onclick = () => {
            conditions = conditions.filter((other) => other !== condition);
            redraw();
          };
          const box = make('div', { className: 'condition' });
          box.append(pickField, pickCheck);
          if (!needsNoValue.has(condition.check)) {
            const { type } = condition.field;
            let input;
            if (choiceTypes.has(type)) {
              const names = new Set(
                items.flatMap(
                  (item) => readValue(item, condition.field.id).choices
                )
              );
              input = make(
                'select',
                {},
                make('option', { value: '' }, 'Choose…'),
                ...[...names]
                  .sort(collator.compare)
                  .map((name) => make('option', { value: name }, name))
              );
            } else
              input = make('input', {
                type:
                  type === 'number'
                    ? 'number'
                    : checksOf(type)[1][0] === 'least'
                      ? 'date'
                      : 'text',
                step: 'any',
              });
            input.setAttribute('aria-label', 'Value');
            input.value = condition.value;
            input.oninput = () => {
              condition.value = input.value;
              update();
            };
            box.append(input);
          }
          box.append(remove);
          return box;
        })
      );
    };

    search.oninput = update;
    addFilter.onclick = () => {
      const field = fields[0];
      conditions.push({ field, check: checksOf(field.type)[0][0], value: '' });
      drawConditions();
      update();
      bar.lastElementChild.querySelector('select').focus();
    };
    reset.onclick = () => {
      conditions = [];
      sort = null;
      search.value = '';
      drawConditions();
      update();
    };
    update();
    return { view, tools, bar, count };
  };

  document.querySelectorAll('[data-database]').forEach((database, number) => {
    const sections = [...database.children].filter(
      (child) => 'view' in child.dataset
    );
    if (!sections.length) return;
    const tabs = make('div', { className: 'tabs' });
    tabs.setAttribute('role', 'tablist');
    const toolbar = make('div', { className: 'toolbar' }, tabs);
    database.prepend(toolbar);
    // A view is prepared when it is first opened, since it may hold many rows.
    const ready = new Map();
    const buttons = sections.map((section, index) => {
      const button = make(
        'button',
        { type: 'button', id: `tab-${number}-${index}` },
        section.dataset.name
      );
      button.setAttribute('role', 'tab');
      section.id = `view-${number}-${index}`;
      section.setAttribute('role', 'tabpanel');
      section.setAttribute('aria-labelledby', button.id);
      button.setAttribute('aria-controls', section.id);
      section.querySelector('.view-name').hidden = true;
      button.onclick = () => choose(index);
      button.onkeydown = (event) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const next = (index + step + sections.length) % sections.length;
        choose(next);
        buttons[next].focus();
      };
      return button;
    });
    tabs.append(...buttons);
    // The sidebar leads to the views of the database that is the page.
    const isPage = database.parentElement.localName === 'main';
    const viewInAddress = () => {
      const index = Number(/^#view=(\d+)$/.exec(location.hash)?.[1] ?? NaN);
      return isPage && sections[index] ? index : null;
    };

    const open = (chosen) => {
      if (!ready.has(chosen)) {
        const parts = setUpView(sections[chosen]);
        sections[chosen].prepend(parts.bar, parts.count);
        toolbar.append(parts.tools);
        ready.set(chosen, parts);
      }
      sections.forEach((section, index) => {
        section.hidden = index !== chosen;
        const parts = ready.get(index);
        if (parts) parts.tools.hidden = index !== chosen;
        buttons[index].setAttribute('aria-selected', String(index === chosen));
        buttons[index].tabIndex = index === chosen ? 0 : -1;
      });
    };
    const initial = Number(database.dataset.database) || 0;
    // Kept in the address, so that the way back leads to the same view.
    const choose = (index) => {
      if (isPage) location.replace(`#view=${index}`);
      open(index);
    };
    addEventListener('hashchange', () => {
      if (isPage) open(viewInAddress() ?? initial);
    });
    open(viewInAddress() ?? initial);
  });

  // A link to a block inside a closed toggle opens the way to it.
  const reveal = () => {
    let id;
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      return;
    }
    const target = id && document.getElementById(id);
    if (!target) return;
    for (let at = target; at; at = at.parentElement)
      if (at instanceof HTMLDetailsElement) at.open = true;
    target.scrollIntoView();
  };
  addEventListener('hashchange', reveal);
  reveal();
})();
