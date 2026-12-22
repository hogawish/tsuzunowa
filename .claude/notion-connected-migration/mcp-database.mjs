// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';

const opNames = new Map(Object.entries({
  checkbox_is: 'equals', checkbox_is_not: 'does_not_equal',
  enum_is: 'equals', enum_is_not: 'does_not_equal',
  enum_contains: 'contains', enum_does_not_contain: 'does_not_contain',
  number_is: 'equals', number_is_not: 'does_not_equal',
  number_greater_than: 'greater_than', number_less_than: 'less_than',
  number_greater_than_or_equal_to: 'greater_than_or_equal_to',
  number_less_than_or_equal_to: 'less_than_or_equal_to',
  is_empty: 'is_empty', is_not_empty: 'is_not_empty',
  status_is: 'equals', status_is_not: 'does_not_equal',
}));

const apiType = (type) => type === 'text' ? 'rich_text' : type;

function convertFilter(rule) {
  if (!rule) return null;
  if (rule.type === 'group' && ['and', 'or'].includes(rule.operator) && Array.isArray(rule.filters))
    return { [rule.operator]: rule.filters.map(convertFilter) };
  const property = rule.property;
  const operator = opNames.get(rule.operator);
  if (rule.type !== 'property' || !operator) return { property };
  const isEmpty = ['is_empty', 'is_not_empty'].includes(operator);
  if (!isEmpty && rule.value?.type !== 'exact' &&
      !(rule.propertyType === 'status' && rule.value?.type === 'is_option')) return { property };
  return { property, [apiType(rule.propertyType)]: { [operator]: isEmpty ? true : rule.value.value } };
}

function convertGroup(group) {
  if (!group) return null;
  return { type: group.propertyType, property_id: group.property, sort: group.sort,
    hide_empty_groups: group.hideEmptyGroups,
    group_by: typeof group.groupBy === 'string' ? group.groupBy : group.groupBy?.type };
}

// Every key this converter reads. A key outside this set is reported rather
// than ignored: a setting nobody converts must not look like a setting nobody
// had. Add a key here only together with the code that converts it.
const readViewKeys = new Set(['dataSourceUrl', 'name', 'type', 'displayProperties', 'columnWidths',
  'wrapProperties', 'simpleFilters', 'advancedFilter', 'sorts', 'quickFilters', 'groupBy', 'subGroupBy',
  'cover', 'cardSize', 'coverAspect', 'cardLayoutMode']);

const emptyValue = (value) => value == null || value === false ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);

// Notion keeps the filter bar and the advanced builder apart. Both narrow the
// same view, so both have to reach the converter; dropping either one leaves a
// view that opens cleanly and shows the wrong records.
function composeFilter(state) {
  const simple = Array.isArray(state.simpleFilters)
    ? state.simpleFilters.map((entry) => entry?.filter ?? entry) : [];
  const rules = [...simple, ...(state.advancedFilter ? [state.advancedFilter] : [])];
  if (!rules.length) return null;
  if (rules.length === 1) return convertFilter(rules[0]);
  return { and: rules.map(convertFilter) };
}

function convertView({ url, state }, schema, sourceUrl, note = () => {}) {
  assert(/^view:\/\/[a-f0-9-]+$/i.test(url) && state?.dataSourceUrl === sourceUrl &&
    typeof state.name === 'string' && typeof state.type === 'string', 'Invalid or unrelated Notion MCP view');
  for (const key of Object.keys(state))
    if (!readViewKeys.has(key) && !emptyValue(state[key]))
      note('view-setting', key, state.name);
  const display = state.displayProperties;
  const properties = Array.isArray(display) ? [...new Set([...display, ...Object.keys(schema)])].map((name) => ({
    property_id: name, visible: display.includes(name),
    ...(state.columnWidths?.[name] != null && { width: state.columnWidths[name] }),
    ...(state.wrapProperties?.includes(name) && { wrap: true }),
  })) : undefined;
  return {
    id: url, name: state.name, type: state.type, filter: composeFilter(state), sorts: state.sorts,
    quick_filters: state.quickFilters,
    configuration: {
      type: state.type, properties, group_by: convertGroup(state.groupBy), sub_group_by: convertGroup(state.subGroupBy),
      cover: state.cover, card_layout: state.cardLayoutMode === 'default' ? null : state.cardLayoutMode,
      cover_size: state.cardSize, cover_aspect: state.coverAspect,
    },
  };
}

function recordProperty(value, property) {
  if (value == null) return;
  const { id, type } = property;
  let mapped = value;
  switch (type) {
    case 'title':
    case 'rich_text':
      // Rows mode uses Notion-flavored Markdown for rich text. Keep unsupported
      // formatting visible in the differences rather than interpreting it here.
      if (typeof value !== 'string') return { id, type };
      mapped = [{ type: 'text', plain_text: value, annotations: { color: 'default' },
        ...(type === 'rich_text' && /[<*_`\[]/.test(value) && { type: 'mcp-markdown' }) }];
      break;
    case 'checkbox':
      mapped = value === '__YES__' || value === true ? true :
        value === '__NO__' || value === false ? false : value;
      break;
    case 'select':
    case 'status':
      mapped = { id: value };
      break;
    case 'multi_select':
      // The connector also returns multi-select values as JSON-encoded arrays.
      // Malformed or unknown values must still reach the difference reporter.
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          return { id, type, [type]: value };
        }
      }
      mapped = Array.isArray(value) && value.every((option) => typeof option === 'string')
        ? value.map((id) => ({ id })) : { invalid: true };
      break;
    case 'date':
      mapped = typeof value === 'string' ? { start: value } : value;
      break;
  }
  return { id, type, [type]: mapped };
}

function propertyDefinition(name, definition) {
  const type = apiType(definition.type);
  let options = definition.options;
  // Current connector responses describe statuses by their group. Preserve
  // the option order within each standard group and retain older flat captures.
  if (type === 'status' && !options && definition.groups &&
      ['to_do', 'in_progress', 'complete'].every((group) =>
        definition.groups[group] === undefined || Array.isArray(definition.groups[group]))) {
    options = ['to_do', 'in_progress', 'complete'].flatMap((group) => definition.groups[group] ?? []);
  }
  if (options) {
    assert(Array.isArray(options) && options.every((option) => typeof option?.name === 'string') &&
      new Set(options.map((option) => option.name)).size === options.length, 'Ambiguous Notion MCP option names');
  }
  return {
    id: name, name, type,
    [type]: options ? { options: options.map(({ name, color }) => ({ id: name, name, color })) } : {},
  };
}

// Accept the actual state and rows returned by Notion MCP before converting
// to the shared internal shape. MCP names are keys consistently across tools.
export function normalizeMcpDatabase(database) {
  const mcp = database.mcp;
  if (!mcp) return database;
  const details = [];
  const note = (code, setting, view) => details.push({ code, setting, ...(view && { view }) });
  const source = mcp.dataSource;
  const rows = mcp.rows;
  assert(source?.schema && typeof source.url === 'string' && source.url.startsWith('collection://') &&
    Array.isArray(mcp.views) && rows?.has_more === false && Array.isArray(rows.results),
  'The Notion MCP database needs its schema, view results and a complete row list');
  const entries = Object.entries(source.schema);
  const titleEntry = entries.find(([, definition]) => definition.type === 'title');
  assert(titleEntry, 'Notion MCP did not return the database title property');
  const title = titleEntry[0];
  const properties = Object.fromEntries(entries.map(([name, definition]) => [
    name, propertyDefinition(name, definition),
  ]));
  const records = rows.results.map((row) => {
    const markdown = Object.hasOwn(mcp.recordMarkdown ?? {}, row.url) ? mcp.recordMarkdown[row.url] : undefined;
    assert(typeof row[title] === 'string' && typeof markdown === 'string',
      'Fetch the full body of every Notion MCP row before planning');
    const values = Object.fromEntries(Object.values(properties).flatMap((property) => {
      if (!Object.hasOwn(row, property.name)) return [];
      const value = recordProperty(row[property.name], property);
      return value ? [[property.name, value]] : [];
    }));
    return { url: row.url, title: row[title], properties: values, markdown };
  });
  const views = mcp.views.map((view) => convertView(view, source.schema, source.url, note));
  return { ...database, properties, views, records, mcpDetails: details };
}
