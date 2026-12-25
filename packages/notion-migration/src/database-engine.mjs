// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
export function createDatabaseConverter(generateNKeysBetween) {
  function stableId(suffix, ...parts) {
    const digest = createHash('sha256')
      .update(JSON.stringify(parts))
      .digest('hex');
    return '0' + digest.slice(0, 25) + suffix;
  }

  const fieldTypes = new Map(
    Object.entries({
      title: 'name',
      rich_text: 'text',
      number: 'number',
      checkbox: 'boolean',
      select: 'select',
      status: 'select',
      multi_select: 'multi_select',
      date: 'date',
      url: 'url',
      email: 'email',
      phone_number: 'phone',
    })
  );
  // A resolved People field can also group a board. Notion's original author
  // is not the Tsuzunowa importer, so computed author fields stay unbound.
  const boardGroupFields = ['select', 'multi_select', 'collaborator'];
  // This app keeps one day per date column. The last day of a Notion date range
  // goes into a second column, which the timeline takes as its end.
  const endName = (name) => name + '(終了)';
  // Notion names its zoom after the span in sight, this app after the unit it
  // draws. A Notion month draws its days.
  const timelineScales = {
    hours: 'day',
    day: 'day',
    week: 'day',
    bi_week: 'day',
    month: 'day',
    quarter: 'week',
    year: 'month',
    '5_years': 'month',
  };
  const colours = new Map(
    Object.entries({
      default: 'gray',
      pink: 'pink',
      purple: 'purple',
      gray: 'gray',
      brown: 'brown',
      orange: 'orange',
      yellow: 'yellow',
      green: 'green',
      blue: 'blue',
      red: 'red',
    })
  );
  const textOf = (items) =>
    items
      ?.map((item) => item.plain_text ?? item.text?.content ?? '')
      .join('') ?? '';
  const orderedKeys = (items) => generateNKeysBetween(null, null, items.length);
  const fieldValue = (type, value) => ({ type, value });
  const normalDate = (value) =>
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    !Number.isNaN(Date.parse(value));
  const orderedObject = (items) =>
    Object.fromEntries(items.map((item) => [item.id, item]));
  const decodedId = (id) => {
    try {
      return decodeURIComponent(id);
    } catch {
      return id;
    }
  };

  function recordValue(property, field, note) {
    const value = property?.[property.type];
    if (value == null) return;
    switch (field.type) {
      case 'text': {
        if (!Array.isArray(value)) break;
        if (
          value.some(
            (part) =>
              part.href ||
              (part.type && part.type !== 'text') ||
              Object.entries(part.annotations ?? {}).some(([key, setting]) =>
                key === 'color' ? setting !== 'default' : setting === true
              )
          )
        )
          note('record-field-format');
        const text = textOf(value);
        if (text) return fieldValue('text', text);
        return;
      }
      case 'number':
        if (typeof value === 'number' && Number.isFinite(value))
          return fieldValue('number', value);
        break;
      case 'boolean':
        if (typeof value === 'boolean') return fieldValue('boolean', value);
        break;
      case 'select': {
        const option = field.optionIds.get(value.id);
        if (option) return fieldValue('string', option);
        break;
      }
      case 'multi_select': {
        if (!Array.isArray(value)) break;
        const selected = value.map((option) => field.optionIds.get(option.id));
        if (selected.some((id) => !id)) break;
        if (selected.length) return fieldValue('string_array', selected);
        return;
      }
      case 'date': {
        const day =
          typeof value.start === 'string' ? value.start.slice(0, 10) : null;
        if (normalDate(day)) {
          if (
            value.start !== day ||
            value.time_zone ||
            (value.end && (!field.endFieldId || !normalDate(value.end)))
          )
            note('record-date-time-or-range');
          return fieldValue('string', day);
        }
        break;
      }
      case 'url': {
        if (!URL.canParse(value)) break;
        const url = new URL(value);
        if (
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          [...url.searchParams.keys()].some((key) =>
            /^(x-amz-|x-goog-|signature$|awsaccesskeyid$)/i.test(key)
          )
        )
          break;
        return fieldValue('string', url.href);
      }
      default:
        if (typeof value === 'string' && value)
          return fieldValue('string', value);
        if (value === '') return;
    }
    note('record-field-value');
  }

  const textual = {
    equals: 'is_equal_to',
    does_not_equal: 'is_not_equal_to',
    contains: 'contains',
    does_not_contain: 'does_not_contain',
    starts_with: 'starts_with',
    ends_with: 'ends_with',
  };
  const numeric = {
    equals: 'is_equal_to',
    does_not_equal: 'is_not_equal_to',
    greater_than: 'is_greater_than',
    less_than: 'is_less_than',
    greater_than_or_equal_to: 'is_greater_than_or_equal_to',
    less_than_or_equal_to: 'is_less_than_or_equal_to',
  };
  const dates = {
    equals: 'is_equal_to',
    before: 'is_before',
    after: 'is_after',
    on_or_before: 'is_on_or_before',
    on_or_after: 'is_on_or_after',
  };
  const dictionaryValue = (map, key) =>
    Object.hasOwn(map, key) ? map[key] : undefined;

  function filterCondition(filter, fields) {
    const field = fields.get(filter?.property);
    if (!field) return null;
    // Notion encodes rich text conditions as rich_text, including title columns.
    const conditions =
      filter[field.source.type] ??
      (field.type === 'name' ? filter.rich_text : null);
    if (!conditions || Object.keys(conditions).length !== 1) return null;
    const [[op, value]] = Object.entries(conditions);
    let operator;
    let mapped = value;
    if (
      ['is_empty', 'is_not_empty'].includes(op) &&
      value === true &&
      field.type !== 'boolean'
    ) {
      operator = op;
      mapped = undefined;
    } else if (['name', 'text', 'url', 'email', 'phone'].includes(field.type)) {
      // The destination uses SQL LIKE for string patterns. Preserve literal matching
      // only when no LIKE metacharacter or quote needs an escaping rule.
      if (typeof value === 'string' && value && !/['%_\\\x00-\x1f]/.test(value))
        operator = dictionaryValue(textual, op);
    } else if (field.type === 'number' && Number.isFinite(value)) {
      operator = dictionaryValue(numeric, op);
    } else if (field.type === 'date' && normalDate(value)) {
      operator = dictionaryValue(dates, op);
    } else if (
      field.type === 'boolean' &&
      typeof value === 'boolean' &&
      ['equals', 'does_not_equal'].includes(op)
    ) {
      operator = value === (op === 'equals') ? 'is_true' : 'is_false';
      mapped = undefined;
    } else if (['select', 'multi_select'].includes(field.type)) {
      const option = field.source[field.source.type]?.options?.find(
        (item) => item.name === value
      );
      const id = field.optionIds.get(option?.id);
      const ops =
        field.type === 'select'
          ? ['equals', 'does_not_equal']
          : ['contains', 'does_not_contain'];
      if (id && ops.includes(op)) {
        operator = op === ops[0] ? 'is_in' : 'is_not_in';
        mapped = [id];
      }
    }
    return operator
      ? {
          type: 'field',
          fieldId: field.id,
          operator,
          ...(mapped !== undefined && { value: mapped }),
        }
      : null;
  }

  // A condition this converter cannot express is dropped instead of failing
  // the whole filter. A view's conditions are joined with AND, so dropping a
  // conjunct only widens the view: it shows records Notion hid, and never
  // hides records Notion showed. Extra rows are a visible, correctable
  // approximation; a missing row is silent loss. Every drop is still reported.
  function viewFilters(filter, fields, makeId, note) {
    if (!filter) return {};
    function rules(item) {
      if (!item) {
        note('view-filter', 'missing condition', true);
        return [];
      }
      if (Array.isArray(item.and)) return item.and.flatMap(rules);
      if (Array.isArray(item.or)) {
        const options = item.or.map((child) => filterCondition(child, fields));
        const first = options[0];
        if (
          options.length &&
          first?.operator === 'is_in' &&
          options.every(
            (option) =>
              option?.operator === 'is_in' && option.fieldId === first.fieldId
          )
        )
          // Several options of one field read as a single condition, which is
          // what a person editing the view here would have written.
          return [
            {
              ...first,
              value: [...new Set(options.flatMap(({ value }) => value))],
            },
          ];
        // Anything else is a group of its own. A saved view here holds one
        // level of grouping, so an OR whose every branch converts is kept as
        // that group, whatever fields and operators the branches use.
        if (options.length && options.every(Boolean))
          return [{ type: 'group', operator: 'or', filters: options }];
        // A branch that did not convert cannot simply be left out: every
        // branch of an OR widens the view, so a group missing one hides
        // records the Notion view showed. The group goes as a whole.
        note(
          'view-filter',
          'OR expression across unsupported conditions',
          true
        );
        return [];
      }
      const condition = filterCondition(item, fields);
      if (!condition) {
        const property = fields.get(item.property);
        note(
          'view-filter',
          property?.source.name ?? item.property ?? 'unsupported condition',
          true
        );
        return [];
      }
      return [condition];
    }
    const flat = rules(filter);
    if (!flat.length) return {};
    const used = new Set();
    return orderedObject(
      flat.map((rule, index) => {
        // A group has no field of its own, and two conditions on one field
        // would collide, so either takes an id derived from its position.
        if (rule.type === 'group')
          return {
            ...rule,
            id: makeId('vf', index),
            filters: rule.filters.map((child, branch) => ({
              ...child,
              id: makeId('vf', index, branch),
            })),
          };
        const id = used.has(rule.fieldId) ? makeId('vf', index) : rule.fieldId;
        used.add(rule.fieldId);
        return { ...rule, id };
      })
    );
  }

  // Which records a view shows is the thing that must not change. Layout,
  // ordering and the choice of columns do not change it, so they are reported
  // as approximations the import can live with. Any other code keeps blocking
  // the view until a person decides: a setting nobody has reasoned about must
  // not be waved through just because it was added later.
  const presentationOnly = new Set([
    'view-presentation',
    'view-sort',
    'view-columns',
  ]);

  function mapView(view, fields, makeId, report) {
    const note = (code, setting, approximate) =>
      report(code, setting, approximate ?? presentationOnly.has(code));
    // Notion has view types this app has no answer for.
    // A table carries the view's name, its records and its conditions, so the
    // saved view survives in a readable form instead of vanishing. The type it
    // could not keep is reported.
    let layout = ['table', 'board', 'gallery', 'list', 'calendar'].includes(
      view.type
    )
      ? view.type
      : 'table';
    const configuration = view.configuration ?? {};
    let calendarDate = null;
    let timeline = null;
    // A calendar lays its records out on the date in one field, which this
    // app reads from groupBy. Without that field there is no calendar to
    // show, so such a view falls back to a table like any other type this
    // app cannot keep.
    if (layout === 'calendar') {
      const date = fields.get(configuration.date_property_id);
      if (date?.type === 'date') calendarDate = date.id;
      else {
        layout = 'table';
        note('view-group', configuration.date_property_id ?? 'missing', true);
        note('view-type', 'calendar shown as a table', true);
      }
    }
    // A timeline is stored as a table with a timeline setting, so an app that
    // does not know the setting still shows the records.
    if (view.type === 'timeline') {
      const start = fields.get(configuration.date_property_id);
      if (start?.type === 'date') {
        timeline = { startFieldId: start.id };
        if (configuration.end_date_property_id) {
          const end = fields.get(configuration.end_date_property_id);
          if (end?.type === 'date') timeline.endFieldId = end.id;
          else
            note(
              'view-group',
              'timeline end: ' + configuration.end_date_property_id,
              true
            );
        } else if (start.endFieldId) timeline.endFieldId = start.endFieldId;
        const zoom = configuration.preference?.zoom_level;
        const scale = dictionaryValue(timelineScales, zoom);
        if (scale) timeline.scale = scale;
        else if (zoom) note('view-presentation', 'zoom_level');
      } else
        note('view-group', configuration.date_property_id ?? 'missing', true);
    }
    if (layout !== view.type && !timeline) {
      if (typeof view.type !== 'string' || !view.type) {
        note('view-type', 'missing');
        return null;
      }
      if (view.type !== 'calendar')
        note('view-type', view.type + ' shown as a table', true);
    }
    const attributes = { layout };
    if (calendarDate) attributes.groupBy = calendarDate;
    if (timeline) attributes.timeline = timeline;
    if (layout === 'gallery') {
      const cover = configuration.cover;
      if (
        cover?.type === 'page_content' ||
        cover?.type === 'page_content_first'
      ) {
        attributes.galleryCover = 'first-image';
        note('view-presentation', `${cover.type} image order may differ`);
      } else if (cover === null) {
        attributes.galleryCover = 'none';
      } else if (!Object.hasOwn(configuration, 'cover')) {
        attributes.galleryCover = 'none';
        note('view-presentation', 'cover source was not supplied');
      } else if (cover?.type === 'page_cover') {
        attributes.galleryCover = 'page-cover';
        note(
          'view-presentation',
          'page cover images are unavailable in this import'
        );
      } else if (cover?.type === 'property') {
        attributes.galleryCover = 'none';
        const field = fields.get(cover.property_id);
        // File properties are not represented as record field values yet.
        note(
          'view-presentation',
          field?.source.name ?? cover.property_id ?? 'cover property'
        );
      } else if (cover?.type) {
        attributes.galleryCover = 'none';
        note('view-presentation', 'cover: ' + cover.type);
      } else {
        attributes.galleryCover = 'none';
        note('view-presentation', 'cover source is invalid');
      }
      if (['small', 'medium', 'large'].includes(configuration.cover_size))
        attributes.galleryCoverSize = configuration.cover_size;
      else if (configuration.cover_size)
        note('view-presentation', 'cover_size');
      if (['contain', 'cover'].includes(configuration.cover_aspect))
        attributes.galleryCoverAspect = configuration.cover_aspect;
      else if (configuration.cover_aspect)
        note('view-presentation', 'cover_aspect');
      if (['list', 'compact'].includes(configuration.card_layout))
        attributes.galleryCardLayout = configuration.card_layout;
      else if (configuration.card_layout)
        note('view-presentation', 'card_layout');
    }
    const filters = viewFilters(view.filter, fields, makeId, note);
    if (filters) attributes.filters = filters;
    if (Array.isArray(view.sorts) && view.sorts.length) {
      const sorts = [];
      const used = new Set();
      for (const [index, sort] of view.sorts.entries()) {
        const field = fields.get(sort.property);
        // Notion and Tsuzunowa use different semantics for option and array ordering.
        if (
          !field ||
          ![
            'name',
            'text',
            'number',
            'date',
            'boolean',
            'url',
            'email',
            'phone',
          ].includes(field.type) ||
          !['ascending', 'descending'].includes(sort.direction) ||
          used.has(field.id)
        ) {
          note('view-sort', sort.property ?? sort.timestamp ?? 'unknown');
          continue;
        }
        used.add(field.id);
        const prefix = String(index).padStart(4, '0');
        sorts.push({
          id: prefix + makeId('vs', index).slice(4),
          fieldId: field.id,
          direction: sort.direction === 'ascending' ? 'asc' : 'desc',
        });
      }
      attributes.sorts = orderedObject(sorts);
    }
    const group = configuration.group_by;
    if (group || layout === 'board') {
      const field = fields.get(group?.property_id);
      if (
        (layout === 'board' || timeline) &&
        boardGroupFields.includes(field?.type)
      ) {
        attributes.groupBy = field.id;
        if (group.type === 'status' && group.group_by === 'group')
          note(
            'view-group',
            'status buckets mapped to individual statuses',
            true
          );
        // Order is presentation. Hidden and empty groups are shown here
        // instead, which widens the view rather than hiding a record.
        if (
          (group.sort && group.sort.type !== 'manual') ||
          group.groups?.length ||
          group.hide_empty_groups ||
          group.hidden_groups?.length
        )
          note('view-group', 'group order or visibility', true);
      } else {
        // Relations are not imported as a field, so a timeline grouped by one
        // keeps its bars and says which grouping is missing.
        note(
          'view-group',
          timeline
            ? `timeline not grouped by ${group.type ?? 'unknown'}: ${group.property_name ?? group.property_id}`
            : (group?.property_id ?? 'missing'),
          true
        );
        // A board with nothing to group by has no columns to draw. The records
        // and the conditions are the same either way, so it reads as a table.
        if (layout === 'board') {
          layout = 'table';
          attributes.layout = 'table';
          note('view-type', 'board shown as a table', true);
        }
      }
    }
    // Notion's API returns the grouping of a timeline but does not document it,
    // so its absence is reported instead of read as "not grouped".
    if (timeline && group === undefined)
      note('view-group', 'timeline grouping was not supplied', true);
    // The second level of grouping has no counterpart here. The first level
    // still groups the board, and no record is hidden by its absence.
    if (configuration.sub_group_by) note('view-group', 'secondary group', true);
    const columns = Array.isArray(configuration.properties)
      ? configuration.properties
      : [];
    const columnKeys = orderedKeys(columns);
    const presentation = [];
    for (const [index, column] of columns.entries()) {
      const field = fields.get(column.property_id);
      if (!field) {
        if (column.visible !== false)
          note(
            'view-columns',
            column.property_name ?? column.property_id ?? 'unknown'
          );
        continue;
      }
      const width =
        Number.isFinite(column.width) &&
        column.width >= 40 &&
        column.width <= 2000
          ? column.width
          : undefined;
      if (column.width != null && width === undefined)
        note('view-columns', 'column width');
      for (const key of [
        'wrap',
        'status_show_as',
        'card_property_width_mode',
        'date_format',
        'time_format',
      ]) {
        if (column[key] != null && column[key] !== false)
          note('view-columns', field.source.name + ': ' + key);
      }
      if (field.type === 'name') {
        if (index !== 0 || column.visible === false)
          note('view-columns', 'title placement or visibility');
        if (width && layout === 'list') note('view-columns', 'title width');
        else if (width) attributes.nameWidth = width;
      } else {
        if (width && layout === 'list')
          note('view-columns', field.source.name + ': width');
        presentation.push({
          id: field.id,
          index: columnKeys[index],
          ...(typeof column.visible === 'boolean' && {
            display: column.visible,
          }),
          ...(width && layout !== 'list' && { width }),
        });
      }
    }
    if (presentation.length) attributes.fields = orderedObject(presentation);
    if (timeline) {
      if (configuration.arrows_by?.property_id)
        note('view-presentation', 'arrows_by');
      if (configuration.color_by) note('view-presentation', 'color_by');
    }
    if (view.quick_filters && Object.keys(view.quick_filters).length)
      note('view-presentation', 'quick filters');
    for (const key of [
      ...(layout === 'gallery' ? [] : ['cover']),
      'subtasks',
      'frozen_column_index',
      'wrap_cells',
      'show_vertical_lines',
      ...(layout === 'gallery'
        ? []
        : ['cover_size', 'cover_aspect', 'card_layout']),
    ]) {
      if (
        configuration[key] != null &&
        configuration[key] !== false &&
        configuration[key] !== -1
      )
        note('view-presentation', key);
    }
    return attributes;
  }

  // Build a separate typed companion definition. The caller supplies its new
  // ID, name and position; the original field and record values stay intact.
  function convertTypedField(property, existing) {
    assert(
      existing &&
        typeof existing.id === 'string' &&
        typeof existing.name === 'string' &&
        typeof existing.index === 'string',
      'Invalid destination field'
    );
    const type = fieldTypes.get(property?.type);
    if (!type || type === 'name' || type === 'text') return null;
    if (existing.type !== 'text') return null;
    const next = {
      id: existing.id,
      type,
      name: existing.name,
      index: existing.index,
    };
    if (['select', 'multi_select'].includes(type)) {
      const options = property[property.type]?.options ?? [];
      const optionOrder = orderedKeys(options);
      next.options = orderedObject(
        options.map((option, order) => ({
          id: stableId('so', existing.id, option.id),
          name: option.name,
          index: optionOrder[order],
          color: colours.get(option.color) ?? 'gray',
        }))
      );
    }
    return next;
  }

  // A ZIP import already has field and option IDs. Bind compatible Notion
  // properties to those IDs before reusing the saved-view converter.
  function convertExistingView(
    databaseId,
    view,
    properties,
    destinationFields,
    bindings = {},
    rangeBindings = {}
  ) {
    const details = [];
    const fields = new Map();
    // Notion's columns that no column here can hold, by the ID a view names
    // them with.
    const unmatched = new Map();
    for (const source of Object.values(properties)) {
      const type =
        source.type === 'people' ? 'collaborator' : fieldTypes.get(source.type);
      const explicit = bindings[source.id];
      const matches = Object.hasOwn(bindings, source.id)
        ? (explicit ? [destinationFields[explicit]] : []).filter(
            (entry) => entry?.type === type
          )
        : type === 'name'
          ? [{ id: 'name', type }]
          : Object.values(destinationFields).filter(
              (entry) =>
                entry.type === type &&
                (entry.name === source.name ||
                  (type === 'collaborator' &&
                    entry.name === source.name + ' (Notion People)'))
            );
      if (matches.length !== 1) {
        // No column of the right kind to hold this one. A condition or a
        // sort that names it has nothing to work on and is dropped below,
        // and the report then says which column, and why, instead of an
        // identifier nobody can look up.
        unmatched.set(source.id, source);
        unmatched.set(decodedId(source.id), source);
        continue;
      }
      const target = matches[0];
      const optionIds = new Map();
      for (const option of source[source.type]?.options ?? []) {
        const sameName = Object.values(target.options ?? {}).filter(
          (item) => item.name === option.name
        );
        if (sameName.length === 1) optionIds.set(option.id, sameName[0].id);
      }
      const field = { id: target.id, type, source, optionIds };
      const lastDay = endName(source.name);
      if (type === 'date') {
        const ends = Object.values(destinationFields).filter(
          (entry) => entry.type === 'date' && entry.name === lastDay
        );
        const verifiedEnd = rangeBindings[source.id];
        if (
          verifiedEnd &&
          destinationFields[verifiedEnd]?.type === 'date' &&
          verifiedEnd !== target.id
        )
          field.endFieldId = verifiedEnd;
        else if (
          (ends.length || Object.hasOwn(rangeBindings, source.id)) &&
          view.type === 'timeline' &&
          !view.configuration?.end_date_property_id
        )
          details.push({
            code: 'view-group',
            setting: 'unverified timeline range end: ' + lastDay,
            view: view.name,
            approximate: true,
          });
      }
      fields.set(source.id, field);
      fields.set(decodedId(source.id), field);
    }
    const settings = mapView(
      view,
      fields,
      (...key) => stableId(key[0], databaseId, view.id, ...key.slice(1)),
      (code, setting, approximate) => {
        // A dropped condition or sort names the column it was on. Where that
        // column is one nothing here can hold, say so by name: "the column
        // is gone" is what a person can act on, and a bare ID is not.
        const lost = unmatched.get(setting);
        details.push({
          code,
          setting: lost
            ? lost.name + ' (no ' + lost.type + ' column here to read)'
            : setting,
          view: view.name,
          ...(approximate && { approximate: true }),
        });
      }
    );
    return { settings, details };
  }

  // The date properties that hold a range in any of these records.
  function dateRangeProperties(records) {
    return [
      ...new Set(
        records.flatMap(({ properties }) =>
          Object.values(properties ?? {})
            .filter(({ type, date }) => type === 'date' && date?.end)
            .map(({ id }) => id)
        )
      ),
    ];
  }

  // The API reader and MCP capture supply the same property and view metadata.
  function convertDatabase(id, database) {
    assert(
      database &&
        Array.isArray(database.views) &&
        database.properties &&
        typeof database.properties === 'object' &&
        !Array.isArray(database.properties),
      'A database snapshot must contain a property map and view list'
    );
    const details = [];
    const note = (code, setting, view) =>
      details.push({ code, setting, ...(view && { view }) });
    const fields = new Map();
    const definitions = [];
    const properties = Object.values(database.properties);
    const reservedNames = new Set(
      properties.map(({ name }) => name.trim().normalize('NFC'))
    );
    const rangeName = (name) => {
      let result = endName(name),
        suffix = 2;
      while (reservedNames.has(result.trim().normalize('NFC')))
        result = name + '(終了 ' + suffix++ + ')';
      reservedNames.add(result.trim().normalize('NFC'));
      return result;
    };
    const propertyOrder = orderedKeys(properties);
    // A date gets its end column when a record holds a range, or when a
    // timeline takes both of its ends from that one date.
    const ranges = new Set([
      ...(database.dateRanges ?? []),
      ...dateRangeProperties(database.records ?? []),
      ...database.views
        .filter(
          ({ type, configuration }) =>
            type === 'timeline' && !configuration?.end_date_property_id
        )
        .map(({ configuration }) => configuration?.date_property_id),
    ]);
    const hasRange = (source) =>
      [...ranges].some(
        (key) =>
          key === source.id ||
          key === source.name ||
          (typeof key === 'string' && decodedId(key) === decodedId(source.id))
      );
    let nameField = 'Name';
    for (const [index, source] of properties.entries()) {
      assert(
        typeof source?.id === 'string' && typeof source.name === 'string',
        'Invalid database property metadata'
      );
      const type = fieldTypes.get(source.type);
      if (!type) {
        note('database-field-type', source.name + ' (' + source.type + ')');
        continue;
      }
      const fieldId = type === 'name' ? 'name' : stableId('fd', id, source.id);
      const field = { id: fieldId, type, source, optionIds: new Map() };
      fields.set(source.id, field);
      if (type === 'name') {
        nameField = source.name;
        continue;
      }
      const base = {
        id: fieldId,
        type,
        name: source.name,
        index: propertyOrder[index],
      };
      if (
        type === 'number' &&
        source.number?.format &&
        source.number.format !== 'number'
      )
        note('database-field-format', source.name + ' (number format)');
      if (['select', 'multi_select'].includes(type)) {
        const options = source[source.type]?.options ?? [];
        const optionOrder = orderedKeys(options);
        base.options = orderedObject(
          options.map((option, order) => {
            const optionId = stableId('so', fieldId, option.id);
            field.optionIds.set(option.id, optionId);
            return {
              id: optionId,
              name: option.name,
              index: optionOrder[order],
              color: colours.get(option.color) ?? 'gray',
            };
          })
        );
      }
      definitions.push(base);
      if (type === 'date' && hasRange(source)) {
        field.endFieldId = stableId('fd', id, source.id, 'end');
        const [endIndex] = generateNKeysBetween(
          propertyOrder[index],
          propertyOrder[index + 1] ?? null,
          1
        );
        definitions.push({
          id: field.endFieldId,
          type: 'date',
          name: rangeName(source.name),
          index: endIndex,
        });
      }
    }
    for (const field of [...fields.values()]) {
      const alias = decodedId(field.source.id);
      if (!fields.has(alias)) fields.set(alias, field);
    }
    for (const field of [...new Set(fields.values())]) {
      if (!fields.has(field.source.name)) fields.set(field.source.name, field);
    }
    const order = orderedKeys(database.views);
    const views = database.views.flatMap((view, index) => {
      assert(
        typeof view?.id === 'string' && typeof view.name === 'string',
        'Invalid database view metadata'
      );
      const viewNote = (code, setting, approximate) =>
        details.push({
          code,
          setting,
          view: view.name,
          ...(approximate && { approximate: true }),
        });
      const attributes = mapView(
        view,
        fields,
        (...key) => stableId(key[0], id, view.id, ...key.slice(1)),
        viewNote
      );
      return attributes
        ? [
            {
              sourceId: view.id,
              name: view.name,
              settings: { ...attributes, index: order[index] },
            },
          ]
        : [];
    });
    if (!views.length)
      views.push({
        sourceId: '__default',
        name: 'Default',
        settings: { layout: 'table', index: 'a0' },
      });
    return {
      settings: {
        fields: orderedObject(definitions),
        nameField: { name: nameField },
      },
      views,
      details,
      record(properties) {
        const details = [];
        const values = [];
        for (const property of Object.values(properties ?? {})) {
          const field = fields.get(property.id);
          if (!field || field.type === 'name') continue;
          const value = recordValue(property, field, (code) =>
            details.push({ code, setting: field.source.name })
          );
          if (value) values.push([field.id, value]);
          const end = property.date?.end;
          if (value && field.endFieldId && typeof end === 'string') {
            const day = end.slice(0, 10);
            if (normalDate(day))
              values.push([field.endFieldId, fieldValue('string', day)]);
          }
        }
        return { fields: Object.fromEntries(values), details };
      },
    };
  }

  return {
    stableId,
    convertExistingView,
    convertDatabase,
    convertTypedField,
    dateRangeProperties,
  };
}
