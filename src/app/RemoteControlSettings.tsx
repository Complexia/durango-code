import React from 'react';
import { AlertTriangle, HardDrive, Link2, Minus, Plus, Trash2 } from 'lucide-react';
import { useOrionStore, type FleetSettings, type RemoteControlSettings as RemoteControlSettingsValue } from '../store';
import type { RemoteControlState, RemoteMachineEntry } from '../types';
import type { OrionAccountState } from './appTypes';
import { formatStorageBytes } from '../antigravity-storage-helpers.js';
import {
  evaluateAntigravityVersionLag,
  formatRemoteAntigravityBackupDetail,
  formatRemoteAntigravityStorageSummary,
  isRemoteAntigravityStorageWarning,
  resolveRemoteAntigravityStorageThresholdBytes,
} from '../remote-antigravity-health.js';
import {
  parseRemotePortDraft,
  remoteControlIsAuthenticated,
} from './remote-control-policy';
import { FleetCapacity, FleetJobs, FleetPriority, useFleetStatus } from './FleetActivity';
import { allowFleetJobs, setFleetAgentTrust, setFleetMember } from './fleet-preferences';
import { RemotePairing } from './RemotePairing';

const emptyFleet: FleetSettings = { enabled: false, machines: {} };

// Unpair requests can finish together before React renders (or after this
// tab closes). Read the live store so a later reply never restores a grant.
export function forgetUnpairedMachine(machineId: string) {
  const state = useOrionStore.getState();
  const fleet = state.remoteControlSettings.fleet;
  if (fleet && (fleet.machines?.[machineId] || fleet.trustedAgents?.includes(machineId))) {
    state.setRemoteControlSettings({ fleet: setFleetMember(fleet, machineId) });
  }
}

function Toggle({ label, checked, disabled, title, describedBy, onChange }: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  describedBy?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="provider-toggle" title={title ?? label}>
      <input type="checkbox" role="switch" aria-label={label} aria-describedby={describedBy} checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.target.checked)} />
      <span />
    </label>
  );
}

function AgentTrust({ name, checked, onChange }: {
  name: string;
  checked: boolean;
  onChange: (allow: boolean) => void;
}) {
  const descriptionId = React.useId();
  const label = `Allow jobs from my agents on ${name}`;
  return (
    <div className="fleet-agent-trust">
      <div className="setting-label">
        <div className="setting-label-title">{label}</div>
        <div id={descriptionId} className="setting-label-desc">
          Full-access agents you start on {name} with a Fleet snapshot can run commands on this computer and other Fleet members.
        </div>
      </div>
      <Toggle label={label} describedBy={descriptionId} checked={checked} onChange={onChange} />
    </div>
  );
}

// The engine (server, pairing, sessions) lives in main; this panel mirrors its
// state over remote:state and only mounts while the tab is open, so it owns
// its own subscription instead of routing through App (same reasoning as
// SkillsSettings).
export type RemoteControlSettingsProps = {
  remoteControlSettings: RemoteControlSettingsValue;
  setRemoteControlSettings: (updates: Partial<RemoteControlSettingsValue>) => void;
  accountState: OrionAccountState;
  formatCheckedTime: (iso: string) => string;
  localAntigravityVersion?: string | null;
  localAntigravityStorageThresholdBytes?: number | null;
};

const remoteControlErrorMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error && cause.message ? cause.message : fallback;

const RemoteMachineAntigravityHealth = ({
  machine,
  localAntigravityVersion,
  localStorageThresholdBytes,
  formatCheckedTime,
}: {
  machine: RemoteMachineEntry;
  localAntigravityVersion: string | null;
  localStorageThresholdBytes: number | null;
  formatCheckedTime: (iso: string) => string;
}) => {
  const health = machine.status === 'connected' ? machine.antigravity : null;
  if (!health) return null;

  if (!health.installed) {
    return (
      <div className="remote-agy-health" title={health.checkedAt ? `Checked ${formatCheckedTime(health.checkedAt)}` : undefined}>
        <span className="remote-agy-chip muted">Antigravity: Not installed</span>
      </div>
    );
  }

  const versionLag = evaluateAntigravityVersionLag(health.cliVersion, {
    localVersion: localAntigravityVersion,
  });
  const storageSummary = formatRemoteAntigravityStorageSummary(health.storage);
  const backupDetail = formatRemoteAntigravityBackupDetail(health.storage);
  const effectiveThresholdBytes = resolveRemoteAntigravityStorageThresholdBytes(
    health.storage,
    localStorageThresholdBytes
  );
  const storageWarning = isRemoteAntigravityStorageWarning(health.storage, localStorageThresholdBytes);
  const storageTooltipParts = [
    storageWarning
      ? `Antigravity conversation storage exceeds ${formatStorageBytes(effectiveThresholdBytes)} warning threshold`
      : 'Saved Antigravity conversations on this machine',
    backupDetail,
    health.checkedAt ? `Checked ${formatCheckedTime(health.checkedAt)}` : null,
  ].filter(Boolean);

  return (
    <div className="remote-agy-health-wrap">
      <div className="remote-agy-health">
        <span
          className={`remote-agy-chip${versionLag.lagging ? ' warning' : ''}`}
          title={
            health.checkedAt
              ? `Antigravity CLI version (checked ${formatCheckedTime(health.checkedAt)})`
              : 'Antigravity CLI version'
          }
        >
          {health.cliVersion ? `agy v${health.cliVersion}` : 'Antigravity installed'}
        </span>
        {health.planTier?.name && (
          <span className="remote-agy-chip plan" title="Cached Antigravity plan tier on this machine">
            {health.planTier.name}
          </span>
        )}
        {storageSummary && (
          <span
            className={`remote-agy-chip storage${storageWarning ? ' warning' : ''}`}
            title={storageTooltipParts.join(' · ')}
          >
            {storageWarning ? <AlertTriangle size={11} /> : <HardDrive size={11} />}
            <span>{storageSummary}</span>
          </span>
        )}
      </div>
      {versionLag.lagging && versionLag.summary && (
        <div className="remote-agy-lag-nudge" role="note">
          <AlertTriangle size={12} className="remote-agy-lag-icon" />
          <span>{versionLag.summary}</span>
        </div>
      )}
    </div>
  );
};

const RemoteControlSettings = React.memo(function RemoteControlSettings({
  remoteControlSettings,
  setRemoteControlSettings,
  accountState,
  formatCheckedTime,
  localAntigravityVersion = null,
  localAntigravityStorageThresholdBytes = null,
}: RemoteControlSettingsProps) {
  const [remoteState, setRemoteState] = React.useState<RemoteControlState | null>(null);
  const [portDraft, setPortDraft] = React.useState(String(remoteControlSettings.port));
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    let useInitialState = true;
    void window.orion?.remoteControlGetState?.()
      .then((state) => {
        if (useInitialState) setRemoteState(state);
      })
      .catch((cause) => {
        if (useInitialState) {
          setError(remoteControlErrorMessage(cause, 'Could not load remote control state.'));
        }
      });
    const unsubscribe = window.orion?.onRemoteState?.((state) => {
      // A delayed initial request mustn't overwrite a newer pairing update.
      useInitialState = false;
      if (mountedRef.current) setRemoteState(state);
    });
    return () => {
      useInitialState = false;
      unsubscribe?.();
    };
  }, []);

  React.useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  React.useEffect(() => {
    setPortDraft(String(remoteControlSettings.port));
  }, [remoteControlSettings.port]);

  const authenticated = remoteControlIsAuthenticated(
    accountState.authenticated,
    remoteState?.authenticated
  );
  // The engine reports available:false when it could not read or persist
  // pairings at all — pairing forms would only produce failures, so hide them.
  const engineReady = remoteState?.available !== false;
  // Enabling needs a signed-in account and an engine that can run. Each gets
  // its own reason: an engine that could not start is not a signed-out user.
  const engineStarting = remoteState === null || remoteState.starting === true;
  const engineUnavailable = remoteState?.available === false && !engineStarting;
  const enableBlockedReason = !accountState.authenticated
    ? 'Sign in to your Durango account first'
    : engineStarting
      ? 'Remote control is starting…'
      : engineUnavailable
        ? (remoteState?.error ?? 'Remote control is unavailable on this machine')
        : null;
  const settings = remoteControlSettings;
  const host = remoteState?.host;
  const machines = remoteState?.machines ?? [];
  const effectiveLocalAntigravityVersion =
    remoteState?.antigravity?.cliVersion ?? localAntigravityVersion ?? null;
  const overInternet = settings.connectionMode === 'relay';
  const relay = host?.relay;
  const fleet = settings.fleet ?? emptyFleet;
  const canManage = settings.enabled && engineReady && !engineStarting;
  const canConnect = authenticated && canManage;
  const fleetActive = canConnect && fleet.enabled === true;
  const activity = useFleetStatus(fleetActive ? fleet : null);
  const changeFleet = (updates: Partial<FleetSettings>) =>
    setRemoteControlSettings({ fleet: { ...fleet, ...updates } });

  const commitPortDraft = () => {
    const port = parseRemotePortDraft(portDraft);
    if (port === null) {
      setPortDraft(String(settings.port));
      return;
    }
    setPortDraft(String(port));
    if (port !== settings.port) setRemoteControlSettings({ port });
  };

  const handleRelayDeregister = async () => {
    setError(null);
    setBusyId('relay-deregister');
    try {
      // Leave internet mode first so a reconnect cannot re-register the
      // machine in the same breath, then delete the registration.
      if (settings.connectionMode === 'relay') {
        setRemoteControlSettings({ connectionMode: 'direct' });
      }
      const result = await window.orion?.remoteRelayDeregister?.();
      if (!mountedRef.current) return;
      if (result?.ok) {
        setNotice('This machine was removed from your machine list at Durango Cloud.');
      } else {
        setError(result?.error ?? 'Could not remove this machine from Durango Cloud.');
      }
    } catch (cause) {
      if (mountedRef.current) {
        setError(remoteControlErrorMessage(cause, 'Could not remove this machine from Durango Cloud.'));
      }
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    setBusyId(deviceId);
    try {
      const result = await window.orion?.remoteRevokeDevice?.({ deviceId });
      if (!result?.ok && mountedRef.current) setError(result?.error ?? 'Could not revoke this device.');
    } catch (cause) {
      if (mountedRef.current) {
        setError(remoteControlErrorMessage(cause, 'Could not revoke this device.'));
      }
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleRemoveMachine = async (machineId: string) => {
    setBusyId(machineId);
    try {
      const result = await window.orion?.remoteRemoveMachine?.({ machineId });
      if (!result?.ok && mountedRef.current) setError(result?.error ?? 'Could not remove this machine.');
      if (result?.ok) forgetUnpairedMachine(machineId);
    } catch (cause) {
      if (mountedRef.current) {
        setError(remoteControlErrorMessage(cause, 'Could not remove this machine.'));
      }
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleConnectMachine = async (machineId: string) => {
    setBusyId(machineId);
    setError(null);
    try {
      const result = await window.orion?.remoteConnectMachine?.({ machineId });
      if (!result?.ok && mountedRef.current) setError(result?.error ?? 'Could not connect.');
    } catch (cause) {
      if (mountedRef.current) setError(remoteControlErrorMessage(cause, 'Could not connect.'));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const pairing = canManage && (
    <RemotePairing
      key={settings.connectionMode}
      host={host}
      overInternet={overInternet}
      port={settings.port}
      authenticated={authenticated}
      fleetEnabled={fleetActive}
    />
  );

  return (
    <div className="fleet-panel">
      <div className="settings-group-label">Connections</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Remote control</div>
            <div className="setting-label-desc">
              Pair your devices to run agents and control them remotely. Connections are encrypted end to end.
              {!accountState.authenticated && ' Sign in to the same Durango account on both devices.'}
            </div>
          </div>
          <Toggle
            label="Remote control"
            checked={settings.enabled}
            title={enableBlockedReason ?? undefined}
            disabled={Boolean(enableBlockedReason) && !settings.enabled}
            onChange={(enabled) => setRemoteControlSettings({
              enabled,
              allowIncoming: enabled,
              ...(!enabled && fleet.enabled ? { fleet: { ...fleet, enabled: false } } : {}),
            })}
          />
        </div>
        {settings.enabled && (
          <div className="setting-row">
            <div className="setting-label">
              <div className="setting-label-title">Connect over the internet</div>
              <div className="setting-label-desc">
                {overInternet
                  ? relay?.online
                    ? 'Online via Durango Cloud. Your devices and app.durango.sh can reach this machine.'
                    : relay?.error || 'Connecting to Durango Cloud…'
                  : 'Currently limited to your local network or VPN. Turn on to use the Durango Cloud relay and web app.'}
              </div>
            </div>
            <Toggle label="Connect over the internet" checked={overInternet}
              onChange={(enabled) => setRemoteControlSettings({ connectionMode: enabled ? 'relay' : 'direct' })} />
          </div>
        )}
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Enable Fleet</div>
            <div className="setting-label-desc">
              {!settings.enabled
                ? 'Share builds, tests and other jobs across machines. Turn on Remote control to get started.'
                : fleet.enabled
                  ? 'Add machines below to share jobs. Turning Fleet off keeps Remote control and your pairings.'
                  : 'Enable Fleet on both machines to share jobs with paired devices. Manual remote control works with Fleet off.'}
            </div>
          </div>
          <Toggle label="Enable Fleet" checked={settings.enabled && fleet.enabled === true}
            disabled={!settings.enabled || (!canConnect && !fleet.enabled)}
            onChange={(enabled) => changeFleet({ enabled })} />
        </div>
        {fleetActive && (
          <div className="setting-row">
            <div className="setting-label">
              <div className="setting-label-title">Distribute checks automatically</div>
              <div className="setting-label-desc">Run eligible checks on machines with available capacity.</div>
            </div>
            <Toggle label="Distribute checks automatically" checked={fleet.autoChecks !== false}
              onChange={(autoChecks) => changeFleet({ autoChecks })} />
          </div>
        )}
      </div>

      {remoteState?.error && <div className="skills-message error" role="alert">{remoteState.error}</div>}
      {(error || notice) && <div role="status" className={error ? 'skills-message error' : 'skills-message'}>{error || notice}</div>}

      {canManage && (machines.length > 0 || fleetActive) && (
        <>
          <div className="settings-group-label">{fleetActive ? 'Machines' : 'Machines you can control'}</div>
          <div className="settings-group settings-group-overflowing">
            {fleetActive && (
              <div className="setting-row fleet-flex-row">
                <div className="setting-label">
                  <div className="setting-label-title">
                    {remoteState?.machineName || 'This machine'}
                    {remoteState?.machineName && <span className="remote-status-chip">This machine</span>}
                  </div>
                  <FleetCapacity machine={activity.status?.machines?.find((entry) => entry.local || entry.id === 'local')} />
                </div>
                <FleetPriority local name="this machine" value={fleet.local ?? 'normal'} onChange={(local) => changeFleet({ local })} />
              </div>
            )}
            {machines.map((machine) => {
              const preference = Object.hasOwn(fleet.machines ?? {}, machine.id) ? fleet.machines[machine.id] : undefined;
              const member = fleetActive && !!preference;
              return (
                <div key={machine.id} className="setting-row fleet-flex-row">
                  <div className="setting-label">
                    <div className="setting-label-title">
                      {machine.name}
                      <span className={`remote-status-chip ${machine.status}`}>
                        {machine.status === 'connected'
                          ? 'Connected'
                          : machine.status === 'connecting'
                            ? 'Connecting…'
                            : machine.reason === 'signed_out'
                              ? 'Signed out'
                              : machine.status === 'error' && machine.reason !== 'offline'
                                ? 'Error'
                                : 'Offline'}
                      </span>
                      {machine.status === 'connected' && (machine.protocolVersion === 2 || Boolean(machine.pqSuite)) && (
                        <span className="remote-status-chip connected" title={machine.pqSuite ?? 'X25519+ML-KEM-1024'}>
                          PQ-E2EE
                        </span>
                      )}
                    </div>
                    <div className="setting-label-desc">
                      {machine.status === 'connected' && machine.route === 'lan'
                        ? 'Connected over your local network'
                        : machine.status === 'connected' && machine.route === 'relay'
                          ? 'Connected over the internet'
                          : machine.host
                            ? `${machine.host}:${machine.port}`
                            : 'Internet or local network'}
                      {machine.error && ` — ${machine.error}`}
                    </div>
                    {member && <FleetCapacity machine={activity.status?.machines?.find((entry) => entry.id === machine.id)} />}
                    <RemoteMachineAntigravityHealth
                      machine={machine}
                      localAntigravityVersion={effectiveLocalAntigravityVersion}
                      localStorageThresholdBytes={localAntigravityStorageThresholdBytes}
                      formatCheckedTime={formatCheckedTime}
                    />
                  </div>
                  <div className="setting-row-actions">
                    {member && (
                      <FleetPriority name={machine.name} value={preference}
                        onChange={(next) => changeFleet(setFleetMember(fleet, machine.id, next))} />
                    )}
                    {fleetActive && (
                      <button
                        type="button"
                        className="btn secondary small"
                        aria-label={member ? `Remove ${machine.name} from Fleet` : `Add ${machine.name} to Fleet`}
                        title={member ? 'Remove from Fleet and keep paired for remote control' : 'Add this machine to Fleet'}
                        onClick={() => changeFleet(setFleetMember(fleet, machine.id, member ? undefined : 'normal'))}
                      >
                        {member ? <><Minus size={13} /> Remove from Fleet</> : <><Plus size={13} /> Add to Fleet</>}
                      </button>
                    )}
                    {machine.status !== 'connected' && (
                      <button type="button" className="settings-item-action" title="Connect now"
                        aria-label={`Connect to ${machine.name}`} disabled={busyId === machine.id}
                        onClick={() => void handleConnectMachine(machine.id)}>
                        <Link2 size={13} />
                      </button>
                    )}
                    <button type="button" className="settings-item-action danger" title="Unpair this machine"
                      aria-label={`Unpair ${machine.name}`} disabled={busyId === machine.id}
                      onClick={() => void handleRemoveMachine(machine.id)}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                  {member && (
                    <AgentTrust
                      name={machine.name}
                      checked={fleet.trustedAgents?.includes(machine.id) === true}
                      onChange={(allow) => changeFleet(setFleetAgentTrust(fleet, machine.id, allow))}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {fleetActive && <FleetJobs {...activity} formatCheckedTime={formatCheckedTime} />}
      {pairing}

      {canManage && host && host.devices.length > 0 && (
        <>
          <div className="settings-group-label">Devices allowed to control this machine</div>
          <div className="settings-group">
            {host.devices.map((device) => (
              <div key={device.id} className="setting-row fleet-flex-row">
                <div className="setting-label">
                  <div className="setting-label-title">
                    {device.name}
                    {device.connected && <span className="remote-status-chip connected">Connected</span>}
                    {device.connected && (device.protocolVersion === 2 || Boolean(device.pqSuite)) && (
                      <span className="remote-status-chip connected" title={device.pqSuite ?? 'X25519+ML-KEM-1024'}>
                        PQ-E2EE
                      </span>
                    )}
                  </div>
                  <div className="setting-label-desc">
                    {device.pairedAt ? `Paired ${formatCheckedTime(device.pairedAt)}.` : ''}
                    {device.lastSeenAt ? ` Last seen ${formatCheckedTime(device.lastSeenAt)}.` : ''}
                  </div>
                </div>
                <div className="setting-row-actions">
                  {fleetActive && (
                    <>
                      <span className="setting-label-desc">Accept jobs</span>
                      <Toggle label={`Accept Fleet jobs from ${device.name}`}
                        checked={!fleet.blockedDevices?.includes(device.id)}
                        onChange={(allow) => changeFleet(allowFleetJobs(fleet, device.id, allow))} />
                    </>
                  )}
                  <button type="button" className="settings-item-action danger"
                    title="Revoke access to this machine" aria-label={`Revoke access for ${device.name}`}
                    disabled={busyId === device.id} onClick={() => void handleRevokeDevice(device.id)}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {settings.enabled && (
        <>
          <div className="settings-group-label">Connection details</div>
          <div className="settings-group">
            <div className="setting-row">
              <div className="setting-label">
                <div className="setting-label-title">Local port</div>
                <div className="setting-label-desc">
                  {host?.listening
                    ? `Listening on port ${host.port}${host.addresses.length ? ` (${host.addresses.join(', ')})` : ''}.`
                    : host?.error || 'The TCP port other machines use on your network.'}
                  {host?.firewall && (
                    <div className="remote-firewall-notice">
                      This machine’s firewall ({host.firewall.tool}) blocks port {host.firewall.port}.
                      To allow direct connections, run <code>{host.firewall.command}</code> in a terminal here.
                    </div>
                  )}
                </div>
              </div>
              <input
                type="number"
                aria-label="Local port"
                className="remote-port-input"
                min={1024}
                max={65535}
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value)}
                onBlur={commitPortDraft}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') {
                    setPortDraft(String(settings.port));
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
            {authenticated && (
              <div className="setting-row">
                <div className="setting-label">
                  <div className="setting-label-title">Remove from Durango Cloud</div>
                  <div className="setting-label-desc">
                    Removes this machine from app.durango.sh and turns off internet connections. Pairings stay intact.
                  </div>
                </div>
                <button type="button" className="btn secondary small" disabled={busyId === 'relay-deregister'}
                  title="Remove this machine from Durango Cloud" onClick={() => void handleRelayDeregister()}>
                  <Trash2 size={13} /> Remove
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
});

export default RemoteControlSettings;
