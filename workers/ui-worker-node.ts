/**
 * Dedicated UI Worker — runs BackendUI in a separate worker_thread.
 *
 * Protocol:
 *   1. Main thread sends { type: 'init-config', config: { backendUIId } }
 *   2. Main thread sends { type: 'port-transfer', portName: 'ws-relay', port: MessagePort }
 *   3. Worker creates BackendUI, inits it on WorkerBus
 *   4. Worker creates MessagePortUITransport from the received port
 *   5. Worker posts { type: 'ready' }
 *
 * After ready:
 *   - Abject messages are routed via WorkerBus ↔ main bus (standard bus:deliver)
 *   - Frontend WS data is relayed via the MessagePort (main thread relays ws ↔ port)
 */

import { parentPort } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { AbjectId } from '../src/core/types.js';
import { WorkerBus } from '../src/runtime/worker-bus.js';
import type { WorkerInboundMessage } from '../src/runtime/worker-bridge.js';
import { BackendUI, ClientMeta } from '../server/backend-ui.js';
import { MessagePortUITransport } from '../server/ui-transport.js';
import { Log } from '../src/core/timed-log.js';
import { startHeapProbe } from './heap-probe.js';

if (!parentPort) {
  throw new Error('ui-worker-node.ts must be run inside a worker_threads Worker');
}

const port = parentPort;
const log = new Log('UIWorker');

// Worker state
const workerBus = new WorkerBus((data) => port.postMessage(data));
let backendUI: BackendUI | null = null;
let backendUIId: AbjectId | null = null;
/**
 * Per-portName FIFO of metadata pre-announced by the main thread.
 * Node IPC preserves order so a meta msg sent immediately before a
 * port-transfer arrives first, but a queue lets us tolerate batching.
 */
const pendingMeta: Map<string, ClientMeta[]> = new Map();

/**
 * Handle messages from the main thread.
 */
port.on('message', async (data: { type: string; [key: string]: unknown }) => {
  const { type } = data;

  switch (type) {
    case 'init-config': {
      const config = data.config as { backendUIId: string; registryId?: string };
      backendUIId = config.backendUIId as AbjectId;
      log.info(`Received config: backendUIId=${backendUIId.slice(0, 8)}`);

      // Create BackendUI with the pre-assigned ID
      backendUI = new BackendUI();
      backendUI.setId(backendUIId);
      if (config.registryId) {
        backendUI.setRegistryHint(config.registryId as AbjectId);
      }
      await backendUI.init(workerBus);
      log.info('BackendUI initialized on WorkerBus');
      break;
    }

    case 'port-transfer': {
      const portName = data.portName as string;
      const wsPort = data.port as MessagePort;

      if ((portName === 'ws-relay' || portName === 'webrtc-relay') && backendUI) {
        const transport = new MessagePortUITransport(wsPort, { video: portName === 'webrtc-relay' });
        const queue = pendingMeta.get(portName);
        const meta = queue?.shift() ?? { kind: portName === 'webrtc-relay' ? 'webrtc' : 'websocket' };
        if (queue && queue.length === 0) pendingMeta.delete(portName);
        backendUI.addTransport(transport, meta);
        log.info(`${portName} port connected to BackendUI`);
      } else if (portName === 'ws-relay' || portName === 'webrtc-relay') {
        log.warn(`Received ${portName} port but BackendUI not yet initialized`);
      }
      break;
    }

    case 'frontend-client-meta': {
      const portName = data.portName as string;
      const meta = data.meta as ClientMeta;
      if (portName) {
        const queue = pendingMeta.get(portName) ?? [];
        queue.push(meta);
        pendingMeta.set(portName, queue);
      }
      break;
    }

    case 'shutdown': {
      log.info('Shutdown requested — stopping BackendUI...');
      try {
        await backendUI?.stop();
      } catch (err) {
        log.warn('BackendUI stop failed during shutdown:', err);
      }
      backendUI = null;
      log.info('BackendUI stopped');
      port.postMessage({ type: 'shutdown-complete' });
      break;
    }

    // Standard WorkerBridge protocol messages
    case 'bus:deliver': {
      const msg = (data as WorkerInboundMessage).message;
      if (msg) {
        workerBus.deliverFromMain(msg);
      }
      break;
    }

    default:
      log.warn(`Unknown message type: ${type}`);
  }
});

// Report this isolate's heap like every other worker: it is a share of the
// budget the whole process draws from (see workers/heap-probe.ts).
startHeapProbe(port, () => (backendUI ? 1 : 0));

// Signal ready
port.postMessage({ type: 'ready' });
log.info('UI Worker started, waiting for init-config...');
