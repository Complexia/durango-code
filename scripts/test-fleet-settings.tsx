import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { cleanFleetStorage, FleetCapacity, FleetJobs, fleetLogPage, FleetPriority } from '../src/app/FleetActivity';
import { useConfirmDialog } from '../src/app/ConfirmDialog';
import { activeFleetJob, allowFleetJobs, setFleetAgentTrust, setFleetMember } from '../src/app/fleet-preferences';
import { createComposerDraftController } from '../src/app/composerDraft';
import { canChooseBestMachine, chooseBestMachine } from '../src/app/MachinePicker';
import RemoteControlSettings, { forgetUnpairedMachine } from '../src/app/RemoteControlSettings';
import { RemotePairing } from '../src/app/RemotePairing';
import { parseRemotePairingInvitation, remotePairingInvitation } from '../src/app/remote-control-policy';
import { ACTIVE, DONE, fleetPreferences } from '../src/main/fleet/policy.js';
import { defaultRemoteControlSettings, useOrionStore, type Thread } from '../src/store';
import type { RemoteMachineEntry } from '../src/types';
import { mergePersistedState, persistedSettingsOf } from '../src/store/persistence';

const noop = () => {};
const base = useOrionStore.getState();
const remoteOnly = { enabled: true, allowIncoming: true, connectionMode: 'relay' as const, port: 49002 };
const legacy = mergePersistedState({ remoteControlSettings: remoteOnly }, base);
assert.equal(defaultRemoteControlSettings.fleet?.enabled, false);
assert.equal(fleetPreferences(legacy.remoteControlSettings.fleet).enabled, false);
assert.equal(legacy.remoteControlSettings.enabled, true);
assert.equal(legacy.remoteControlSettings.port, remoteOnly.port);

const panel = render(<RemoteControlSettings
  accountState={{ authenticated: false, user: null, expiresAt: null }}
  remoteControlSettings={defaultRemoteControlSettings}
  setRemoteControlSettings={noop} formatCheckedTime={() => ''}
/>);
assert.match(panel, /aria-label="Enable Fleet"[^>]*disabled/);
assert.match(panel, /aria-label="Remote control"[^>]*disabled/);
assert.doesNotMatch(panel, /Fleet jobs|Distribute checks|Generate code/);
const manualPanel = render(<RemoteControlSettings
  accountState={{ authenticated: true, user: null, expiresAt: null }}
  remoteControlSettings={remoteOnly}
  setRemoteControlSettings={noop} formatCheckedTime={() => ''}
/>);
assert.match(manualPanel, /Manual remote control works with Fleet off/);
assert.match(manualPanel, /Connect over the internet/);
assert.match(manualPanel, /Connection details/);
assert.doesNotMatch(manualPanel, /Fleet jobs|Local job storage|Distribute checks|Allow jobs from my agents/);

const first = setFleetMember({ enabled: true, machines: {} }, 'build', 'prefer');
const second = setFleetMember(first, 'ci', 'manual');
const blocked = allowFleetJobs(second, 'controller', false);
assert.deepEqual(first.machines, { build: 'prefer' }, 'membership edits are immutable');
assert.deepEqual(blocked.blockedDevices, ['controller']);
assert.deepEqual(allowFleetJobs(blocked, 'controller', true).blockedDevices, []);
const removed = setFleetMember(blocked, 'build');
assert.deepEqual(removed.machines, { ci: 'manual' });
assert.deepEqual(removed.blockedDevices, ['controller']);
assert.equal(blocked.trustedAgents, undefined, 'pairing and enrollment never grant agent access');
assert.equal(setFleetAgentTrust(blocked, 'not-enrolled', true), blocked);
assert.equal(setFleetAgentTrust({ ...blocked, enabled: false }, 'build', true).trustedAgents, undefined);
const trusted = setFleetAgentTrust(setFleetAgentTrust({ ...blocked, autoChecks: false }, 'ci', true), 'build', true);
assert.deepEqual(trusted.trustedAgents, ['ci', 'build']);
assert.equal(setFleetAgentTrust(trusted, 'build', true), trusted);
assert.deepEqual(setFleetMember(trusted, 'build', 'manual').trustedAgents, trusted.trustedAgents);
assert.deepEqual(setFleetAgentTrust(trusted, 'build', false).trustedAgents, ['ci']);
const unpaired = setFleetMember(trusted, 'build');
assert.deepEqual(unpaired.trustedAgents, ['ci']);
assert.equal(unpaired.autoChecks, false);
assert.deepEqual(unpaired.blockedDevices, ['controller']);
assert.deepEqual(setFleetMember(unpaired, 'build', 'prefer').trustedAgents, ['ci']);
assert.deepEqual(setFleetMember({ ...unpaired, trustedAgents: ['ci', 'build'] }, 'build', 'normal').trustedAgents, ['ci']);
assert.deepEqual(trusted.trustedAgents, ['ci', 'build'], 'the original grants were not mutated');
useOrionStore.setState({ remoteControlSettings: { ...remoteOnly, fleet: trusted } });
const savedTrust = JSON.parse(JSON.stringify(persistedSettingsOf(useOrionStore.getState())));
assert.deepEqual(mergePersistedState(savedTrust, base).remoteControlSettings.fleet, trusted);
await Promise.all(['ci', 'build'].map(id => Promise.resolve().then(() => forgetUnpairedMachine(id))));
assert.deepEqual(useOrionStore.getState().remoteControlSettings, {
  ...remoteOnly, fleet: { ...trusted, machines: {}, trustedAgents: [] },
}, 'simultaneous unpair replies must not restore an earlier grant');

useOrionStore.setState({ remoteControlSettings: { ...remoteOnly, fleet: removed } });
useOrionStore.getState().setRemoteControlSettings({ fleet: { ...removed, enabled: false } });
const disabled = JSON.parse(JSON.stringify(persistedSettingsOf(useOrionStore.getState())));
const restored = mergePersistedState(disabled, base).remoteControlSettings;
assert.deepEqual(restored, { ...remoteOnly, fleet: { ...removed, enabled: false } });
assert.equal(Object.keys(fleetPreferences(restored.fleet).machines).length, 0, 'disabled membership is inert');
useOrionStore.setState(base);

const code = 'ABCD-EFGH-JKMN';
const invitation = remotePairingInvitation('192.168.0.5', 41000, code);
assert.deepEqual(parseRemotePairingInvitation(' ' + invitation.toLowerCase() + '\n'),
  { host: '192.168.0.5', port: 41000, code });
for (const invalid of [
  code, invitation + ' other', 'prefix ' + invitation, invitation.replace(code, 'ABCD'),
  invitation.replace('41000', '99999'), invitation.replace('41000', '0001'),
  invitation.replace('192.168.0.5', '192.168.0.256'), invitation.replace('192.168.0.5', '010.0.0.1'),
  invitation.replace('192.168.0.5', 'https://example.com'),
]) assert.equal(parseRemotePairingInvitation(invalid), null);

const host = {
  enabled: true, listening: true, port: 41000, addresses: ['192.168.0.5'], error: null, devices: [],
  relay: { enabled: true, online: true, error: null },
  pairing: { code, expiresAt: '2026-12-08T12:34:00Z' },
};
const pairing = (overInternet: boolean) => render(<RemotePairing
  overInternet={overInternet} host={host} authenticated fleetEnabled port={41000}
/>);
assert.match(pairing(false), /Copy invitation/);
assert.match(pairing(false), /Host or IP address/);
assert.match(pairing(false), /datetime="2026-12-08T12:34:00Z"/i);
assert.match(pairing(true), /Copy code/);
assert.doesNotMatch(pairing(true), /Host or IP address|192\.168\.0\.5/);

for (const status of ACTIVE) assert.equal(activeFleetJob(status), true);
for (const status of DONE) assert.equal(activeFleetJob(status), false);
for (const status of ['reserved', 'preparing']) assert.equal(activeFleetJob(status), true);
const storage = { bytes: 8 * 1024 ** 3, reclaimableBytes: 5 * 1024 ** 2, completed: 2 };
const jobs = render(<FleetJobs
  status={{
    ok: true, storage, jobs: [
      { id: '1', label: 'Completed test', status: 'timed_out', createdAt: 100, error: 'Time limit' },
      { id: '2', label: 'New check', status: 'collecting', createdAt: 90, machineName: 'Desktop' },
      { id: '3', label: 'Render', status: 'succeeded', createdAt: 80, outputsDir: '/test/outputs' },
      { id: 'incoming:4', incoming: true, label: 'Build', status: 'preparing', createdAt: 70,
        machineName: 'Mac', outputsDir: '/other-machine/outputs' },
    ],
  }}
  pending={false} refresh={noop} formatCheckedTime={() => 'now'}
/>);
assert.ok(jobs.indexOf('New check') < jobs.indexOf('Completed test'));
assert.match(jobs, /Cancel New check/);
assert.doesNotMatch(jobs, /Cancel Completed test/);
assert.match(jobs, /Time limit/);
assert.match(jobs, /timed out/);
assert.match(jobs, /Received from Mac/);
assert.match(jobs, /Show logs for Build/);
assert.match(jobs, /Cancel Build/);
assert.match(jobs, /Open outputs for Render/);
assert.doesNotMatch(jobs, /Open outputs for Build|other-machine/);
assert.match(jobs, /Local job storage/);
assert.match(jobs, /8 GB used · 5 MB can be cleared from 2 finished jobs/);
assert.match(jobs, /Clean up…/);
assert.match(render(<FleetCapacity machine={{ id: 'offline', name: 'Server', reason: 'Waiting for server' }} />), /Waiting for server/);
const capacity = render(<FleetCapacity machine={{ id: 'local', name: 'This machine', capacity: {
  platform: 'linux', arch: 'x64', cores: 8, idleCores: 6, availableBytes: 1024, totalBytes: 4096,
  diskBytes: 65536, gpus: ['GPU'], gpuBusy: true, running: 1, slots: 3, freeSlots: 2, activeThreads: 1,
} }} />);
assert.match(capacity, /GPU reserved/);
assert.match(capacity, /1 active thread/);
assert.match(render(<FleetPriority name="Build" value="manual" onChange={noop} />), /Manual only/);

let cleaned = 0;
const clean = async () => ({ ok: true, removed: ++cleaned });
assert.equal(await cleanFleetStorage({ ...storage, reclaimableBytes: 0 }, clean), undefined);
const declined = cleanFleetStorage(storage, clean);
const confirmation = useConfirmDialog.getState().queue[0].options;
assert.equal(confirmation.focusCancel, true);
assert.equal(confirmation.tone, 'danger');
assert.match(String(confirmation.description), /logs and outputs.*this machine.*5 MB/);
assert.match(confirmation.detail!, /Active jobs, agent workspaces/);
useConfirmDialog.getState().settle(false);
assert.equal(await declined, undefined);
assert.equal(cleaned, 0);
const confirmed = cleanFleetStorage(storage, clean);
assert.equal(cleaned, 0);
useConfirmDialog.getState().settle(true);
assert.equal((await confirmed)?.ok, true);
assert.equal(cleaned, 1);

const offsets: number[] = [];
const logs = async (id: string, offset: number) => {
  assert.equal(id, 'incoming:4');
  offsets.push(offset);
  if (!offset) return { ok: true, text: '🧪', next: 4 };
  if (offset === 4) return { ok: true, text: 'ok', next: 6 };
  return { ok: true, text: '', next: offset };
};
const pg1 = await fleetLogPage('incoming:4', logs);
const pg2 = await fleetLogPage('incoming:4', logs, pg1, 'next');
const end = await fleetLogPage('incoming:4', logs, pg2, 'next');
assert.equal(end.text, 'ok');
assert.equal(end.end, true);
assert.equal((await fleetLogPage('incoming:4', logs, end, 'previous')).text, '🧪');
assert.deepEqual(offsets, [0, 4, 6, 0], 'log navigation preserves byte offsets and opaque incoming ids');
await assert.rejects(fleetLogPage('4', async () => ({ ok: false, error: 'Log unavailable' })), /Log unavailable/);
const thread = { id: 'draft', status: 'idle', modelId: 'codex:test', summary: { messageCount: 0 } } as Thread;
const settings = { ...remoteOnly, fleet: second };
const build: RemoteMachineEntry = {
  id: 'build', name: 'Build', status: 'connected', host: null, port: null, relay: true, pairedAt: null, error: null,
};
const manual = { ...build, id: 'ci' };
const hosts = [build, manual];
assert.equal(canChooseBestMachine(thread, settings, hosts), true);
assert.equal(canChooseBestMachine(thread, settings, [manual]), false);
assert.equal(canChooseBestMachine(thread, remoteOnly, hosts), false);
assert.equal(canChooseBestMachine(thread, { ...settings, enabled: false }, hosts), false);
assert.equal(canChooseBestMachine(thread, restored, hosts), false);
for (const change of [
  { status: 'running' }, { summary: { messageCount: 1 } }, { remote: { threadId: 'host-thread' } },
  { sourceTarget: { branch: 'topic' } }, { durangoWorkspace: {} }, { durangoWorkspaces: [{}] },
  { parentThreadId: 'parent' }, { subagent: {} }, { modelId: 'claude:claude-code-cli' },
]) assert.equal(canChooseBestMachine({ ...thread, ...change } as Thread, settings, hosts), false);

const draft = createComposerDraftController({ load: () => undefined, save: noop });
draft.switchTo(thread.id);
draft.setText('unsent prompt');
const context = { thread, settings, projectPath: '/project', draft, currentMachines: () => hosts };
const active = () => true;
const remote = async () => ({ ok: true, machineId: 'build', reason: '3 free slots' });
assert.deepEqual(await chooseBestMachine(context, async input => {
  assert.deepEqual(input, { projectPath: '/project', modelId: 'codex:test' });
  return remote();
}, active), { machine: build, reason: '3 free slots' });
assert.equal((await chooseBestMachine(context, async () => ({ ok: true, machineId: 'local' }), active))?.machine, null);
await assert.rejects(chooseBestMachine(context, async () => ({ ok: true, machineId: 'ci' }), active));
await assert.rejects(chooseBestMachine(context, async () => ({ ok: false, error: 'Fleet disabled' }), active), /Fleet disabled/);
let open = true;
const manualPick = chooseBestMachine(context, remote, () => open);
open = false;
assert.equal(await manualPick, undefined, 'a closed picker discards in-flight suggestions');
let current: RemoteMachineEntry[] | undefined = hosts;
const invalidated = chooseBestMachine({ ...context, currentMachines: () => current }, remote, active);
current = undefined;
assert.equal(await invalidated, undefined, 'ignore changed thread, settings or project');
current = hosts;
const disconnected = chooseBestMachine({ ...context, currentMachines: () => current }, remote, active);
current = [{ ...build, status: 'offline' }];
await assert.rejects(disconnected, /no longer available/);
const starting = chooseBestMachine(context, remote, active);
draft.setStarting(thread.id, true);
assert.equal(await starting, undefined);
draft.setStarting(thread.id, false);
const attached = chooseBestMachine(context, remote, active);
draft.setAttachments(() => [{ id: 'a', name: 'file', path: '/file', mimeType: 'text/plain', size: 42 }]);
assert.equal(await attached, undefined);
assert.equal(await chooseBestMachine(context, async () => assert.fail('should skip the IPC call'), active), undefined);
draft.flush();
console.log('ok  Fleet opt-in, Remote persistence, invitations, membership, jobs, logs, storage and thread placement');
