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
}));

function convertFilter(rule) {
  if (!rule) return null;
  if (rule.type === 'group' && ['and', 'or'].includes(rule.operator) && Array.isArray(rule.filters))
    return { [rule.operator]: rule.filters.map(convertFilter) };
  const property = rule.property;
  const operator = opNames.get(rule.operator);
  if (rule.type !== 'property' || !operator) return { property };
  const isEmpty = ['is_empty', 'is_not_empty'].includes(operator);
  if (!isEmpty && rule.value?.type !== 'exact') return { property };
  return { property, [rule.propertyType]: { [operator]: isEmpty ? true : rule.value.value } };
}

function convertGroup(group) {
  if (!group) return null;
  return { type: group.propertyType, property_id: group.property, sort: group.sort,
    hide_empty_groups: group.hideEmptyGroups, group_by: group.groupBy?.type };
}

function convertView({ url, state }, schema, sourceUrl) {
  assert(/^view:\/\/[a-f0-9-]+$/i.test(url) && state?.dataSourceUrl === sourceUrl &&
    typeof state.name === 'string' && typeof state.type === 'string', 'Invalid or unrelated Notion MCP view');
  const display = state.displayProperties;
  const properties = Array.isArray(display) ? [...new Set([...display, ...Object.keys(schema)])].map((name) => ({
    property_id: name, visible: display.includes(name),
    ...(state.columnWidths?.[name] != null && { width: state.columnWidths[name] }),
    ...(state.wrapProperties?.includes(name) && { wrap: true }),
  })) : undefined;
  return {
    id: url, name: state.name, type: state.type, filter: convertFilter(state.advancedFilter), sorts: state.sorts,
    quick_filters: state.quickFilters,
    configuration: {
      type: state.type, properties, group_by: convertGroup(state.groupBy), sub_group_by: convertGroup(state.subGroupBy),
      cover: state.cover, card_layout: state.cardLayoutMode === 'default' ? null : state.cardLayoutMode,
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
      mapped = Array.isArray(value) ? value.map((id) => ({ id })) : value;
      break;
    case 'date':
      mapped = typeof value === 'string' ? { start: value } : value;
      break;
  }
  return { id, type, [type]: mapped };
}

// Accept the actual state and rows returned by Notion MCP before converting
// to the shared internal shape. MCP names are keys consistently across tools.
export function normalizeMcpDatabase(database) {
  const mcp = database.mcp;
  if (!mcp) return database;
  const source = mcp.dataSource;
  const rows = mcp.rows;
  assert(source?.schema && typeof source.url === 'string' && source.url.startsWith('collection://') &&
    Array.isArray(mcp.views) && rows?.has_more === false && Array.isArray(rows.results),
  'The Notion MCP database needs its schema, view results and a complete row list');
  const entries = Object.entries(source.schema);
  const title = entries.find(([, definition]) => definition.type === 'title')?.[0];
  assert(title, 'Notion MCP did not return the database title property');
  const properties = Object.fromEntries(entries.map(([name, definition]) => [
    name, { id: name, name, type: definition.type, [definition.type]:
      definition.options ? { options: definition.options.map(({ name, color }) => ({ id: name, name, color })) } : {} },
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
  return { ...database, properties, views: mcp.views.map((view) => convertView(view, source.schema, source.url)), records };
}
