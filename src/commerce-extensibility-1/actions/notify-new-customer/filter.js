// The selected Commerce event fields are flat under data.value.
export function classifyCustomer(params) {
  const value = params?.data?.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'invalid' };
  const { email, created_at, updated_at, id, entity_id } = value;
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof created_at !== 'string' || !created_at.trim() || !Number.isFinite(Date.parse(created_at)) ||
      typeof updated_at !== 'string' || !updated_at.trim() || !Number.isFinite(Date.parse(updated_at))) {
    return { kind: 'invalid' };
  }
  if (created_at !== updated_at) return { kind: 'update' };
  // Admin-created customers carry the ID as entity_id, without id.
  const rawId = [id, entity_id].find((v) => typeof v === 'string' || typeof v === 'number');
  return { kind: 'new', email, created_at, customerId: rawId === undefined ? undefined : String(rawId) };
}
