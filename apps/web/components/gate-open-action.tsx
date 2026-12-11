'use client';

import { useEffect, useState } from 'react';
import { ApiError, apiRequest } from '@/lib/api';
import { errorMessage } from '@/components/ui';

type GateOpenState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'retry'; message: string }
  | { kind: 'finished'; message: string; error?: boolean };

// Nothing was claimed or sent in these cases, so the same verification can be tried again.
function isRetryable(caught: unknown): caught is ApiError {
  return caught instanceof ApiError
    && (caught.status === 429 || caught.code === 'NETWORK_ERROR' || caught.code === 'CONTROLLER_UNAVAILABLE');
}

/** The guard's explicit Open gate step for one allowed verification, until its window ends. */
export function GateOpenAction({
  gate,
  accessEventId,
  expiresAt,
  onOpened,
}: {
  gate: { id: string; name: string };
  accessEventId: string;
  expiresAt: string;
  onOpened?: () => void;
}) {
  const [state, setState] = useState<GateOpenState>({ kind: 'idle' });

  useEffect(() => {
    if (state.kind === 'sending' || state.kind === 'finished') return;
    const timer = window.setTimeout(() => {
      setState({ kind: 'finished', message: 'The gate open window expired.' });
    }, Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, state.kind]);

  async function open() {
    if (state.kind !== 'idle' && state.kind !== 'retry') return;
    setState({ kind: 'sending' });
    try {
      await apiRequest('/api/v1/access/open-gate', {
        method: 'POST',
        body: JSON.stringify({ accessPointId: gate.id, accessEventId }),
      });
      setState({ kind: 'finished', message: `Command sent to ${gate.name}. Check Gate commands for controller status.` });
      onOpened?.();
    } catch (caught) {
      if (isRetryable(caught)) {
        const message = caught.code === 'CONTROLLER_UNAVAILABLE'
          ? `Controller unavailable. Open ${gate.name} manually, or try again.`
          : errorMessage(caught);
        setState({ kind: 'retry', message });
      } else if (caught instanceof ApiError && caught.code === 'GATE_COMMAND_DISPATCH_FAILED') {
        setState({ kind: 'finished', message: `The command may not have reached the controller. Open ${gate.name} manually.`, error: true });
      } else {
        setState({ kind: 'finished', message: errorMessage(caught), error: true });
      }
    }
  }

  return (
    <>
      {state.kind !== 'finished' ? (
        <button className="btn btn-primary" type="button" onClick={open} disabled={state.kind === 'sending'}>
          {state.kind === 'sending' ? 'Sending…' : 'Open gate'}
        </button>
      ) : null}
      {state.kind === 'retry' ? <p className="small" role="alert">{state.message}</p> : null}
      {state.kind === 'finished' ? (
        <p className="small" role={state.error ? 'alert' : 'status'}>{state.message}</p>
      ) : null}
    </>
  );
}
