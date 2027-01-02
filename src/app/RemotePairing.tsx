import React from 'react';
import { Check, Copy, KeyRound, Plus, RefreshCw } from 'lucide-react';
import type { RemoteControlState } from '../types';
import { SelectMenu } from './SelectMenu';
import {
  canGenerateRemotePairingCode,
  parseRemotePairingInvitation,
  parseRemotePortDraft,
  remotePairingInvitation,
} from './remote-control-policy';

type PairingProps = {
  host: RemoteControlState['host'];
  overInternet: boolean;
  port: number;
  authenticated: boolean;
  fleetEnabled: boolean;
};

function PairingCode({ host, overInternet, authenticated }: Pick<PairingProps, 'host' | 'overInternet' | 'authenticated'>) {
  const [address, setAddress] = React.useState('');
  const [copied, setCopied] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const pairing = host?.pairing;
  const canGenerate = authenticated && canGenerateRemotePairingCode({
    connectionMode: overInternet ? 'relay' : 'direct',
    hostListening: Boolean(host?.listening),
    relayOnline: Boolean(host?.relay.online),
  });
  const addresses = [...new Set(host?.addresses)];
  const selectedAddress = addresses.includes(address) ? address : addresses[0];
  const invite = pairing && host && selectedAddress && !(overInternet && host.relay.online)
    ? remotePairingInvitation(selectedAddress, host.port, pairing.code)
    : null;

  React.useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(''), 2200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async (text: string) => {
    setError('');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
    } catch {
      setError('Could not copy. Select the code and copy it manually.');
    }
  };

  const toggle = async () => {
    setError('');
    setBusy(true);
    try {
      const result = pairing
        ? await window.orion?.remoteCancelPairing?.()
        : await window.orion?.remoteStartPairing?.();
      if (!result?.ok) {
        setError(result && 'error' in result && typeof result.error === 'string'
          ? result.error
          : 'Could not update the pairing code.');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update the pairing code.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setting-row fleet-flex-row">
      <div className="setting-label">
        <div className="setting-label-title">Allow another device to control this machine</div>
        <div className="setting-label-desc">
          {pairing ? (
            <>
              Paste the {invite ? 'invitation' : 'code'} in Settings → Fleet on your other device.
              {' '}Valid once, until <time dateTime={pairing.expiresAt}>
                {new Date(pairing.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              </time>.
            </>
          ) : 'Generate a single-use code to share with your other device.'}
        </div>
        {pairing && (
          <div className="fleet-invite">
            <code className="remote-pairing-code">{pairing.code}</code>
            {invite && addresses.length > 1 && (
              <SelectMenu
                compact
                align="left"
                className="fleet-address"
                label="Address to share"
                options={addresses.map((value) => ({ value, label: value }))}
                value={selectedAddress}
                onChange={setAddress}
              />
            )}
            <button type="button" className="btn secondary small" onClick={() => void copy(invite ?? pairing.code)}>
              {copied === (invite ?? pairing.code)
                ? <><Check size={13} /> Copied</>
                : <><Copy size={13} /> {invite ? 'Copy invitation' : 'Copy code'}</>}
            </button>
            {invite && (
              <span className="setting-label-desc">
                Includes {selectedAddress}:{host?.port}
              </span>
            )}
          </div>
        )}
        {error && <div role="alert" className="setting-label-desc setting-update-error">{error}</div>}
      </div>
      <button
        type="button"
        className="btn secondary small"
        disabled={busy || (!pairing && !canGenerate)}
        title={!pairing && !canGenerate ? 'Waiting for a connection' : undefined}
        onClick={() => void toggle()}
      >
        {pairing ? 'Cancel code' : <><KeyRound size={13} /> Generate code</>}
      </button>
    </div>
  );
}

export function RemotePairing({ host, overInternet, port, authenticated, fleetEnabled }: PairingProps) {
  const [pairHost, setPairHost] = React.useState('');
  const [pairPort, setPairPort] = React.useState(String(port));
  const [pairCode, setPairCode] = React.useState('');
  const [directInvite, setDirectInvite] = React.useState(false);
  const [pairing, setPairing] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const direct = !overInternet || directInvite;

  React.useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const prefill = (text: string) => {
    if (!/^Durango\b/i.test(text.trim())) return false;
    const invitation = parseRemotePairingInvitation(text);
    setNotice('');
    if (!invitation) {
      setError('Check the invitation, or enter the code and connection details manually.');
      setPairCode('');
      return true;
    }
    setError('');
    setDirectInvite(true);
    setPairHost(invitation.host);
    setPairPort(String(invitation.port));
    setPairCode(invitation.code);
    return true;
  };

  const canPair = authenticated && !pairing && Boolean(pairCode.trim()) && (!direct || Boolean(pairHost.trim()));
  const pair = async () => {
    if (!canPair) return;
    setError('');
    setNotice('');
    const directPort = direct ? parseRemotePortDraft(pairPort) : null;
    if (direct && directPort === null) {
      setError('Enter a port from 1024 to 65535.');
      return;
    }
    setPairing(true);
    try {
      const result = await window.orion?.remotePair?.(
        directPort ? { host: pairHost.trim(), port: directPort, code: pairCode } : { code: pairCode }
      );
      if (result?.ok) {
        setNotice(
          `Paired with ${result.machine?.name ?? (direct ? pairHost.trim() : 'your machine')}. ${
            fleetEnabled ? 'Choose Add to Fleet to share jobs.' : 'Choose it above the prompt box to run agents there.'
          }`
        );
        setPairHost('');
        setPairCode('');
        setDirectInvite(false);
      } else {
        setError(result?.error ?? 'Pairing failed.');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Pairing failed.');
    } finally {
      setPairing(false);
    }
  };

  return (
    <>
      <div className="settings-group-label">Pair devices</div>
      <div className="settings-group settings-group-overflowing">
        <form
          className="setting-row remote-pair-form"
          onSubmit={(event) => {
            event.preventDefault();
            void pair();
          }}
          onPaste={(event) => {
            if (!pairing && prefill(event.clipboardData.getData('text/plain'))) event.preventDefault();
          }}
        >
          <div className="setting-label">
            <div className="setting-label-title">Add a machine</div>
            <div className="setting-label-desc">
              On the other machine, sign in to the same account and generate a code in Settings → Fleet.
              {direct ? ' Paste its invitation here to fill in all three fields.' : ' Paste its code here.'}
            </div>
            <div className="remote-pair-inputs">
              <input
                type="text"
                className="remote-pair-code-input"
                aria-label="Pairing code or invitation"
                placeholder={direct ? 'Code or invitation' : 'Pairing code'}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                maxLength={64}
                value={pairCode}
                disabled={pairing}
                onChange={(event) => {
                  if (!prefill(event.target.value)) setPairCode(event.target.value.toUpperCase());
                }}
              />
              {direct && (
                <>
                  <input
                    type="text"
                    aria-label="Host or IP address"
                    placeholder="Host or IP address"
                    value={pairHost}
                    disabled={pairing}
                    onChange={(event) => setPairHost(event.target.value)}
                  />
                  <input
                    type="text"
                    inputMode="numeric"
                    className="remote-pair-port"
                    aria-label="Host port"
                    placeholder="Port"
                    value={pairPort}
                    disabled={pairing}
                    onChange={(event) => setPairPort(event.target.value)}
                  />
                </>
              )}
              <button type="submit" className="btn small" disabled={!canPair}>
                {pairing ? <RefreshCw size={13} className="spinning" /> : <Plus size={13} />}
                {pairing ? 'Pairing…' : 'Pair'}
              </button>
              {directInvite && overInternet && (
                <button type="button" className="btn secondary small" disabled={pairing} onClick={() => setDirectInvite(false)}>
                  Use code only
                </button>
              )}
            </div>
            {error && <div role="alert" className="setting-label-desc setting-update-error">{error}</div>}
            {notice && <div role="status" className="setting-label-desc">{notice}</div>}
          </div>
        </form>
        <PairingCode host={host} overInternet={overInternet} authenticated={authenticated} />
      </div>
    </>
  );
}
