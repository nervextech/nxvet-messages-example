// Turning what a person types ("maria", "DVMs") into who a message goes to.
// Exact names win; otherwise a name that starts with, or has a word starting with, what was typed.
// More than one match is an error that lists them: a message must never go to a guess.

export class ResolveError extends Error {}

const norm = (s) => String(s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function pick(query, items, nameOf, what) {
  const q = norm(query);
  if (!q) throw new ResolveError(`Say which ${what}.`);
  const exact = items.filter((i) => norm(nameOf(i)) === q);
  if (exact.length === 1) return exact[0];
  const partial = exact.length > 1 ? exact : items.filter((i) => {
    const name = norm(nameOf(i));
    return name.startsWith(q) || name.split(' ').some((word) => word.startsWith(q));
  });
  if (partial.length === 1) return partial[0];
  if (partial.length === 0) return null;
  throw new ResolveError(`More than one ${what} matches "${query}": ${partial.map(nameOf).join(', ')}. Use the full name.`);
}

/**
 * Who `to` means in the staff directory: a group or a person, by name or id.
 * Returns the fields to send (`toGroupId`, `toUserId` or `toName`) and a `label` to show.
 */
export function resolveRecipient(to, directory, { selfUserId = null } = {}) {
  const groups = directory?.groups || [];
  const people = (directory?.people || []).filter((p) => !selfUserId || p.userId !== selfUserId);
  if (isUuid(to)) {
    const group = groups.find((g) => g.id.toLowerCase() === to.toLowerCase());
    if (group) return { toGroupId: group.id, label: group.name, kind: 'group' };
    const person = people.find((p) => p.userId?.toLowerCase() === to.toLowerCase());
    if (person) return { toUserId: person.userId, label: person.name, kind: 'person', checkedIn: person.checkedIn };
    throw new ResolveError(`Nobody and no group has the id ${to}.`);
  }
  const group = pick(to, groups, (g) => g.name, 'group');
  let person = null;
  let ambiguous = null;
  try {
    person = pick(to, people, (p) => p.name, 'person');
  } catch (error) {
    ambiguous = error;
  }
  const exactGroup = group && norm(group.name) === norm(to);
  if (group && (exactGroup || (!person && !ambiguous))) return { toGroupId: group.id, label: group.name, kind: 'group' };
  if (ambiguous) throw ambiguous;
  if (group && person) throw new ResolveError(`"${to}" matches the group ${group.name} and ${person.name}. Use the full name.`);
  if (person) {
    return person.userId
      ? { toUserId: person.userId, label: person.name, kind: 'person', checkedIn: person.checkedIn }
      : { toName: person.name, label: person.name, kind: 'person', checkedIn: person.checkedIn };
  }
  const known = [...groups.map((g) => g.name), ...people.map((p) => p.name)];
  throw new ResolveError(`Nobody called "${to}" here.${known.length ? ` You can send to: ${known.join(', ')}.` : ''}`);
}

/** A device by its name, serial or id. */
export function resolveDevice(query, devices) {
  if (isUuid(query)) {
    const byId = devices.find((b) => b.id.toLowerCase() === query.toLowerCase());
    if (byId) return byId;
  }
  const bySerial = devices.find((b) => norm(b.serial) === norm(query));
  if (bySerial) return bySerial;
  const device = pick(query, devices, (d) => d.name, 'device');
  if (!device) throw new ResolveError(`No device called "${query}".${devices.length ? ` Devices: ${devices.map((d) => d.name).join(', ')}.` : ''}`);
  return device;
}
