import { ForeignKeyInfo, SchemaObject } from '../types/schema';

export interface ErColumn {
  name: string;
  dataType: string;
  primaryKey: boolean;
  foreignKey: boolean;
  notNullable: boolean;
  indexNames?: string[];
  comment?: string;
}

export interface ErTable {
  id: string;
  name: string;
  schema?: string;
  kind: 'table' | 'view';
  columns: ErColumn[];
}

interface ErLink extends Pick<ForeignKeyInfo, 'name' | 'sourceColumns' | 'targetColumns' | 'onDelete' | 'onUpdate'> {
  source: string;
  target: string;
}

export interface ErDiagramData {
  tables: ErTable[];
  foreignKeys: ErLink[];
  /** Label used for grouped areas in engines with named namespaces. */
  namespaceKind?: 'schema' | 'database';
  /** True when the driver cannot expose FK metadata. */
  foreignKeysUnsupported?: boolean;
}

export interface BuildErDiagramOptions {
  schema?: string;
  namespaceKind?: 'schema' | 'database';
  foreignKeysUnsupported?: boolean;
}

function identifier(name: string): string {
  return /[."]/.test(name) ? `"${name.replace(/"/g, '""')}"` : name;
}

export function erTableId(schema: string | undefined, table: string): string {
  return schema ? `${identifier(schema)}.${identifier(table)}` : identifier(table);
}

/**
 * Flatten a driver's schema tree into graph-ready tables and discard foreign
 * keys whose endpoints are outside the selected scope.
 */
export function buildErDiagramData(
  schemaObjects: SchemaObject[],
  foreignKeys: ForeignKeyInfo[],
  options: BuildErDiagramOptions = {},
): ErDiagramData {
  const tables: ErTable[] = [];

  function visit(objects: SchemaObject[], inheritedSchema?: string) {
    for (const object of objects) {
      const currentSchema = object.type === 'schema'
        ? object.name
        : object.schema ?? inheritedSchema;

      if ((object.type === 'table' || object.type === 'view')
        && (!options.schema || currentSchema === options.schema)) {
        const columns = (object.children ?? [])
          .filter(child => child.type === 'column')
          .map(child => ({
            name: child.name,
            dataType: columnDataType(child.detail),
            primaryKey: /\(\s*PK(?:\s*[,)]|\s*$)/i.test(child.detail ?? ''),
            foreignKey: false,
            notNullable: Boolean(child.notNullable) || /\(\s*PK(?:\s*[,)]|\s*$)/i.test(child.detail ?? ''),
            indexNames: child.indexNames,
            comment: child.comment,
          }));
        tables.push({
          id: erTableId(currentSchema, object.name),
          name: object.name,
          schema: currentSchema,
          kind: object.type,
          columns,
        });
      }

      if (object.children && object.type !== 'table' && object.type !== 'view') {
        visit(object.children, currentSchema);
      }
    }
  }

  visit(schemaObjects);
  tables.sort((left, right) => left.id.localeCompare(right.id));

  const tableById = new Map(tables.map(table => [table.id, table]));
  const visibleForeignKeys: ErLink[] = [];
  for (const key of foreignKeys) {
    const source = tableById.get(erTableId(key.sourceSchema, key.sourceTable));
    const target = erTableId(key.targetSchema, key.targetTable);
    if (!source || !tableById.has(target)) continue;

    const { name, sourceColumns, targetColumns, onDelete, onUpdate } = key;
    visibleForeignKeys.push({ name, source: source.id, target, sourceColumns, targetColumns, onDelete, onUpdate });
    for (const column of source.columns) {
      if (sourceColumns.includes(column.name)) column.foreignKey = true;
    }
  }

  return {
    tables,
    foreignKeys: visibleForeignKeys,
    namespaceKind: tables.some(table => table.schema) ? (options.namespaceKind ?? 'schema') : undefined,
    foreignKeysUnsupported: options.foreignKeysUnsupported || undefined,
  };
}

/** Strip display badges such as "(PK)" while keeping types with parentheses. */
function columnDataType(detail?: string): string {
  if (!detail) return '';
  return detail.replace(/\s+\((?:PK|PK\s*,[^)]*)\)\s*$/i, '').trim();
}
