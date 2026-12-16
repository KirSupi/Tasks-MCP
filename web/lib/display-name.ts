type NamedRecord = { id: string; name: string };

export function qualifiedName(record: NamedRecord, records: readonly NamedRecord[]) {
  return records.some(other => other.id !== record.id && other.name === record.name)
    ? `${record.name} · ${record.id}` : record.name;
}
