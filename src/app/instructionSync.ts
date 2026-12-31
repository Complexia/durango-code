import type { InstructionSnapshot, InstructionsSettings, OrionState } from '../store/types';
import { defaultInstructionsSettings } from '../store/defaults';

type Profiles = Pick<OrionState, 'instructionOwner' | 'instructionProfiles' | 'instructionsSettings'>;

export function selectInstructionProfile(state: Profiles, owner: string): Profiles {
  const { instructionOwner, instructionProfiles, instructionsSettings } = state;
  if (owner === instructionOwner) return state;
  const profiles = { ...instructionProfiles };
  // Adopt the pre-sync settings once. Signing out or switching accounts
  // thereafter must never seed another account from the previous one.
  const first = !instructionOwner && !Object.keys(profiles).length;
  profiles[instructionOwner] = first ? defaultInstructionsSettings : instructionsSettings;
  const selected = profiles[owner] ?? (first ? instructionsSettings : defaultInstructionsSettings);
  delete profiles[owner];
  return { instructionOwner: owner, instructionProfiles: profiles, instructionsSettings: selected };
}

// Only these three scopes cross the IPC boundary. Missing keys represent clears.
export function sharedFields(settings: InstructionsSettings) {
  const fields: Record<string, string> = {};
  if (settings.generalInstructions) fields.global = settings.generalInstructions;
  for (const [id, text] of Object.entries(settings.providerInstructions ?? {})) {
    if (text) fields['provider:' + id] = text;
  }
  for (const [id, text] of Object.entries(settings.modelInstructions ?? {})) {
    if (text) fields['model:' + id] = text;
  }
  return fields;
}

function withFields(settings: InstructionsSettings, fields: Record<string, string>): InstructionsSettings {
  const providers: Record<string, string> = {};
  const models: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key.startsWith('provider:')) providers[key.slice(9)] = value;
    if (key.startsWith('model:')) models[key.slice(6)] = value;
  }
  return {
    ...settings,
    generalInstructions: fields.global ?? '',
    providerInstructions: providers,
    modelInstructions: models,
  };
}

function copyField(to: Record<string, string>, from: Record<string, string>, key: string) {
  if (from[key]) to[key] = from[key];
  else delete to[key];
}

export function instructionRequest(settings: InstructionsSettings): {
  revision: number;
  fields?: Record<string, string>;
} {
  const { revision = 0, fields: base = {}, conflicts = [] } = settings.sync ?? {};
  const fields = sharedFields(settings);
  // Unresolved conflicts do not block syncing unrelated edits.
  for (const key of conflicts) copyField(fields, base, key);
  const dirty = Object.keys({ ...base, ...fields }).some((key) => base[key] !== fields[key]);
  // A retry that restores the base is still a conditional write. If it wins
  // the race, a delayed original request can no longer overwrite that revert.
  return dirty || settings.sync?.pending?.length ? { revision, fields } : { revision };
}

// Persist the scopes we may have written before starting the request. If
// its acknowledgement is lost, even a subsequent edit back to the old base
// is intentional and cannot be replaced by an incoming snapshot.
export function stageInstructionWrite(
  settings: InstructionsSettings,
  fields: Record<string, string>
): InstructionsSettings {
  const sync = settings.sync ?? { revision: 0, fields: {}, conflicts: [] };
  const pending = new Set(sync.pending);
  for (const key of Object.keys({ ...sync.fields, ...fields })) {
    if (sync.fields[key] !== fields[key]) pending.add(key);
  }
  if (pending.size === sync.pending?.length) return settings;
  return { ...settings, sync: { ...sync, pending: [...pending] } };
}

export function mergeInstructions(settings: InstructionsSettings, remote: InstructionSnapshot): InstructionsSettings {
  const { fields: base = {}, conflicts = [] } = settings.sync ?? {};
  const local = sharedFields(settings);
  const unresolved: string[] = [];
  for (const key of Object.keys({ ...local, ...base, ...remote.fields })) {
    if (local[key] === remote.fields[key]) continue;
    if (local[key] === base[key] && !settings.sync?.pending?.includes(key)) copyField(local, remote.fields, key);
    else if (base[key] !== remote.fields[key] || conflicts.includes(key)) unresolved.push(key);
  }
  return withFields({ ...settings, sync: { ...remote, conflicts: unresolved } }, local);
}

export function resolveInstructionConflict(settings: InstructionsSettings, key: string, useRemote: boolean) {
  const sync = settings.sync;
  if (!sync?.conflicts.includes(key)) return settings;
  const fields = sharedFields(settings);
  if (useRemote) copyField(fields, sync.fields, key);
  return withFields({ ...settings, sync: { ...sync, conflicts: sync.conflicts.filter((k) => k !== key) } }, fields);
}
