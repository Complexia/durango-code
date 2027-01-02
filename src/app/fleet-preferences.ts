import type { FleetPreference, FleetSettings } from '../store';

export const fleetPriorities = [
  { value: 'prefer', label: 'Prefer', hint: 'Favor this machine for new jobs' },
  { value: 'normal', label: 'Normal', hint: 'Balance work across the fleet' },
  { value: 'spare', label: 'Spare', hint: 'Use less often' },
  { value: 'manual', label: 'Manual only', hint: 'Only when chosen by name' },
] satisfies Array<{ value: FleetPreference; label: string; hint: string }>;

export function setFleetMember(fleet: FleetSettings, id: string, preference?: FleetPreference): FleetSettings {
  const machines = { ...fleet.machines };
  const wasMember = Object.hasOwn(machines, id);
  if (preference === undefined) delete machines[id];
  else machines[id] = preference;
  const next = { ...fleet, machines };
  // Only a priority change may retain an earlier grant. Rejoining always
  // starts with one-way access, even if an old preference was left behind.
  return preference && wasMember ? next : setFleetAgentTrust(next, id, false);
}

export function setFleetAgentTrust(fleet: FleetSettings, id: string, allow: boolean): FleetSettings {
  if (allow && (!fleet.enabled || !Object.hasOwn(fleet.machines, id))) return fleet;
  const trusted = new Set(fleet.trustedAgents);
  if (trusted.has(id) === allow) return fleet;
  if (allow) trusted.add(id);
  else trusted.delete(id);
  return { ...fleet, trustedAgents: Array.from(trusted) };
}

export function allowFleetJobs(fleet: FleetSettings, deviceId: string, allow: boolean): FleetSettings {
  const blocked = new Set(fleet.blockedDevices);
  if (allow) blocked.delete(deviceId);
  else blocked.add(deviceId);
  return { ...fleet, blockedDevices: Array.from(blocked) };
}

export const activeFleetJob = (status: string) =>
  ['queued', 'sending', 'reserved', 'preparing', 'running', 'unreachable', 'collecting'].includes(status);
