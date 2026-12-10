/**
 * Peer registry — manages contacts, peer connections, and discovery.
 *
 * Acts as the social layer: tracks known peers, their connection states,
 * and orchestrates WebRTC connections via the signaling server.
 */

import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { Abject } from '../core/abject.js';
import { require as precondition, invariant } from '../core/contracts.js';
import { request as createRequest, event as createEvent } from '../core/message.js';
import type { PeerId, PeerIdentity, PeerContact, PeerConnectionState } from '../core/identity.js';
import { SignalingClient, isRemoteUiEndpoint } from '../network/signaling.js';
import type { SignalingRelay } from '../network/signaling.js';
import { PeerTransport, PeerTransportConfig } from '../network/peer-transport.js';
import type { AuthenticatedSessionMetadata } from '../network/transport.js';
import { Log } from '../core/timed-log.js';
import { isOffline } from '../core/offline.js';

const log = new Log('PeerRegistry');

const PEER_REGISTRY_INTERFACE = 'abjects:peer-registry' as InterfaceId;
const IDENTITY_INTERFACE = 'abjects:identity' as InterfaceId;
const STORAGE_INTERFACE = 'abjects:storage' as InterfaceId;
const STORAGE_KEY_CONTACTS = 'peer-registry:contacts';
const STORAGE_KEY_SIGNALING_URLS = 'peer-registry:signaling-urls';
const STORAGE_KEY_REMOVED_SIGNALING = 'peer-registry:removed-signaling-urls';
const STORAGE_KEY_BLOCKED = 'peer-registry:blocked-peers';
const STORAGE_KEY_GOSSIP_PEERS = 'peer-registry:gossip-peers';
const STORAGE_KEY_NETWORK_POLICY = 'peer-registry:network-policy';
const MAX_GOSSIP_PEERS = 30;
const DEFAULT_SIGNALING_URL = 'wss://signal.abject.world';
/** PeerId = hex(SHA-256(SPKI public key)), see core/identity.ts. */
const PEER_ID_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Who this peer connects to. 'open': any peer it finds or that calls it.
 * 'allowlist': only peers on the allowed list (set at runtime) or pinned by
 * ABJECTS_ALLOWED_PEERS, checked on every offer, every outgoing connection,
 * and again on the authenticated identity once the handshake completes.
 */
export type PeerAdmissionMode = 'open' | 'allowlist';

interface StoredNetworkPolicy {
  fixedSignaling?: boolean;
  admissionMode?: PeerAdmissionMode;
  allowedPeers?: string[];
}

export const PEER_REGISTRY_ID = 'abjects:peer-registry' as AbjectId;

interface NetworkPeerEntry {
  identity: { peerId: string; publicSigningKey: string; publicExchangeKey: string; name: string };
  connectedAt: number;
}

interface StoredContact {
  peerId: string;
  publicSigningKey: string;
  publicExchangeKey: string;
  name: string;
  addresses: string[];
  addedAt: number;
  lastSeen?: number;
}

/** A list from an environment variable: entries separated by commas or spaces. */
function envList(name: string): string[] {
  const raw = (typeof process !== 'undefined' && process.env?.[name]) || '';
  return raw.split(/[\s,]+/).filter(Boolean);
}

function isSignalingUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  } catch {
    return false;
  }
}

interface StoredGossipPeer {
  peerId: string;
  publicSigningKey: string;
  publicExchangeKey: string;
  name: string;
  signalingUrls: string[];
  lastSeen: number;
}

export class PeerRegistry extends Abject {
  private contacts: Map<PeerId, PeerContact> = new Map();
  private blockedPeers: Set<PeerId> = new Set();
  private transports: Map<PeerId, PeerTransport> = new Map();
  /** Authenticated heartbeat-lease session currently accepted for each peer. */
  private authenticatedSessions: Map<PeerId, Readonly<AuthenticatedSessionMetadata>> = new Map();
  private signalingClients: Map<string, SignalingClient> = new Map();
  /** Per-URL throttle for disconnect/error log lines (a down server repeats them forever). */
  private signalingIssueLogAt: Map<string, number> = new Map();
  private savedSignalingUrls: Set<string> = new Set();
  /** URLs the user explicitly removed — prevents gossip from re-adding them. */
  private removedSignalingUrls: Set<string> = new Set();
  private identityId?: AbjectId;
  private storageId?: AbjectId;
  private localIdentity?: PeerIdentity & { exchangePrivateKey?: CryptoKey };

  // Signaling relay fallback (peer-based relay when servers are down)
  private signalingRelayRef?: SignalingRelay;

  // Cached ICE servers (STUN + TURN creds) fetched from the signaling server
  private cachedIceServers?: RTCIceServer[];
  private cachedIceServersAt = 0;

  // Auto-connect state
  private manuallyDisconnected: Set<PeerId> = new Set();
  private autoConnectTimer?: ReturnType<typeof setInterval>;
  /**
   * Set once teardown begins. Every path that builds a PeerTransport checks
   * it after its awaits, so a connection cannot be created behind a shutdown
   * that has already swept the transport map.
   */
  private stopping = false;
  private static readonly AUTO_CONNECT_INTERVAL = 30_000; // 30s
  private static readonly STALE_OFFER_TIMEOUT = 10_000; // 10s (reduced from 15s for faster cleanup)
  private offerTimestamps: Map<string, number> = new Map();
  // Exponential backoff per peer: tracks consecutive failures and next eligible retry time
  private peerRetryState: Map<PeerId, { failures: number; nextRetryAt: number }> = new Map();

  // Network peers (non-contact connected peers, transient — not persisted)
  private networkPeers: Map<PeerId, NetworkPeerEntry> = new Map();
  // Phase 6c: Configurable connection limit (default 20)
  private maxNetworkPeers = 20;

  // Signaling peers (all peers registered on each signaling server)
  private signalingPeers: Map<string, Array<{ peerId: string; name: string; publicSigningKey: string; publicExchangeKey: string }>> = new Map();

  // Persisted gossip peers (non-contacts seen on signaling servers)
  private gossipPeers: Map<string, StoredGossipPeer> = new Map();

  // Track which signaling URL facilitated each transport
  private transportSignalingUrl: Map<string, string> = new Map();

  /**
   * Signaling servers fixed by ABJECTS_SIGNALING_URLS: the only servers used,
   * unchangeable at runtime. Undefined when the variable is not set.
   */
  private readonly pinnedSignalingUrls?: readonly string[];
  /**
   * Use only the configured signaling servers (the pinned ones, or the saved
   * list), never servers learned from peers, from contacts' addresses, or the
   * first-run default. Off: today's behaviour, where gossip adds servers.
   */
  private fixedSignaling = false;
  private admissionMode: PeerAdmissionMode = 'open';
  /** Peers admitted in 'allowlist' mode, set at runtime (setPeerAdmission). */
  private allowedPeers: Set<PeerId> = new Set();
  /** Peers admitted by ABJECTS_ALLOWED_PEERS; always admitted, not removable. */
  private readonly pinnedPeers: ReadonlySet<PeerId>;
  /** ABJECTS_PEER_ADMISSION=allowlist: the mode cannot be opened at runtime. */
  private readonly admissionPinned: boolean;
  /** The policy as last stored, so a pinned setting keeps the user's own
   *  stored choice for when the pin is lifted. */
  private storedPolicy: StoredNetworkPolicy = {};

  // Pending introductions awaiting user acceptance
  private pendingIntroductions: Map<PeerId, {
    peerId: string;
    publicSigningKey: string;
    publicExchangeKey: string;
    name: string;
    fromPeerId: string;
    receivedAt: number;
  }> = new Map();

  constructor() {
    super({
      manifest: {
        name: 'PeerRegistry',
        description:
          'Manages peer contacts, connection states, and orchestrates WebRTC peer-to-peer connections via signaling servers.',
        version: '1.0.0',
        interface: {
            id: PEER_REGISTRY_INTERFACE,
            name: 'PeerRegistry',
            description: 'Peer contact management and connection control',
            methods: [
              {
                name: 'addContact',
                description: 'Add a peer as a contact',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to add' },
                  { name: 'publicSigningKey', type: { kind: 'primitive', primitive: 'string' }, description: 'JWK signing key' },
                  { name: 'publicExchangeKey', type: { kind: 'primitive', primitive: 'string' }, description: 'JWK exchange key' },
                  { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Display name', optional: true },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'removeContact',
                description: 'Remove a peer contact',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to remove' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'listContacts',
                description: 'List all known contacts with their connection states',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'reference', reference: 'PeerContact' } },
              },
              {
                name: 'getContactState',
                description: 'Get the connection state of a specific contact',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID' },
                ],
                returns: { kind: 'primitive', primitive: 'string' },
              },
              {
                name: 'connectToPeer',
                description: 'Initiate a WebRTC connection to a peer',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to connect to' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'disconnectPeer',
                description: 'Disconnect from a peer',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to disconnect' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'connectSignaling',
                description: 'Connect to a signaling server',
                parameters: [
                  { name: 'url', type: { kind: 'primitive', primitive: 'string' }, description: 'WebSocket URL of signaling server' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'findPeer',
                description: 'Search for a peer via signaling servers',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to search for' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getTransport',
                description: 'Get the transport for a connected peer (for PeerRouter)',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID' },
                ],
                returns: { kind: 'reference', reference: 'PeerTransport' },
              },
              {
                name: 'disconnectSignaling',
                description: 'Disconnect from a signaling server by URL',
                parameters: [
                  { name: 'url', type: { kind: 'primitive', primitive: 'string' }, description: 'WebSocket URL of signaling server' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getSignalingUrls',
                description: 'Get the list of connected signaling server URLs',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
              },
              {
                name: 'listSignalingServers',
                description: 'List all configured signaling servers with their connection status',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'reference', reference: 'SignalingServerInfo' } },
              },
              {
                name: 'removeSignalingServer',
                description: 'Remove a signaling server (disconnect and forget)',
                parameters: [
                  { name: 'url', type: { kind: 'primitive', primitive: 'string' }, description: 'WebSocket URL of signaling server' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'introduceContact',
                description: 'Introduce one of your contacts to another connected peer',
                parameters: [
                  { name: 'contactId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID of the contact to introduce' },
                  { name: 'toPeerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID of the recipient' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'acceptIntroduction',
                description: 'Accept a pending contact introduction',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID from the introduction' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'rejectIntroduction',
                description: 'Reject a pending contact introduction',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID from the introduction' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'listPendingIntroductions',
                description: 'List all pending contact introductions awaiting acceptance',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'reference', reference: 'PendingIntroduction' } },
              },
              {
                name: 'getMediaPeerConnection',
                description: 'Get the RTCPeerConnection for a peer (for MediaStream track management)',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID' },
                ],
                returns: { kind: 'reference', reference: 'RTCPeerConnection' },
              },
              {
                name: 'getConnectedPeers',
                description: 'Get all connected peer IDs',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
              },
              {
                name: 'listNetworkPeers',
                description: 'List non-contact connected peers (network mesh participants)',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'reference', reference: 'NetworkPeerInfo' } },
              },
              {
                name: 'promoteToContact',
                description: 'Promote a network peer to a trusted contact',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to promote' },
                  { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Display name', optional: true },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getNetworkPeerCount',
                description: 'Get the count of connected network peers',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'number' },
              },
              {
                name: 'listSignalingPeers',
                description: 'List peers registered on connected signaling servers (excluding self and contacts)',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'reference', reference: 'SignalingPeerInfo' } },
              },
              {
                name: 'blockPeer',
                description: 'Block a peer — disconnect, remove from contacts/network, prevent future connections',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to block' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'unblockPeer',
                description: 'Unblock a previously blocked peer',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to unblock' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'listBlockedPeers',
                description: 'List all blocked peer IDs',
                parameters: [],
                returns: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
              },
              {
                name: 'isBlocked',
                description: 'Check if a peer is blocked',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to check' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getSignalingPolicy',
                description: 'Whether signaling is fixed to the configured servers, whether ABJECTS_SIGNALING_URLS pins them, and the servers allowed',
                parameters: [],
                returns: { kind: 'object', properties: {
                  fixed: { kind: 'primitive', primitive: 'boolean' },
                  pinned: { kind: 'primitive', primitive: 'boolean' },
                  urls: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
                } },
              },
              {
                name: 'setFixedSignaling',
                description: 'Use only the configured signaling servers (true), or also servers learned from peers and contacts (false). Refused while ABJECTS_SIGNALING_URLS pins the list.',
                parameters: [
                  { name: 'fixed', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Fix signaling to the configured servers' },
                ],
                returns: { kind: 'object', properties: { success: { kind: 'primitive', primitive: 'boolean' }, error: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'getPeerAdmission',
                description: 'Mesh admission: the mode (open or allowlist), the allowed peers, the peers pinned by ABJECTS_ALLOWED_PEERS, and whether ABJECTS_PEER_ADMISSION pins the mode',
                parameters: [],
                returns: { kind: 'object', properties: {
                  mode: { kind: 'primitive', primitive: 'string' },
                  peers: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
                  pinnedPeers: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
                  pinned: { kind: 'primitive', primitive: 'boolean' },
                } },
              },
              {
                name: 'setPeerAdmission',
                description: 'Set the admission mode and/or replace the allowed peer list. In allowlist mode only listed peers may connect; connected peers no longer admitted are disconnected.',
                parameters: [
                  { name: 'mode', type: { kind: 'primitive', primitive: 'string' }, description: 'open or allowlist', optional: true },
                  { name: 'peers', type: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } }, description: 'Allowed peer IDs (replaces the list)', optional: true },
                ],
                returns: { kind: 'object', properties: { success: { kind: 'primitive', primitive: 'boolean' }, error: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'allowPeer',
                description: 'Add a peer ID to the allowed list',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to allow' },
                ],
                returns: { kind: 'object', properties: { success: { kind: 'primitive', primitive: 'boolean' }, error: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'disallowPeer',
                description: 'Remove a peer ID from the allowed list; in allowlist mode it is disconnected',
                parameters: [
                  { name: 'peerId', type: { kind: 'primitive', primitive: 'string' }, description: 'Peer ID to remove' },
                ],
                returns: { kind: 'object', properties: { success: { kind: 'primitive', primitive: 'boolean' }, error: { kind: 'primitive', primitive: 'string' } } },
              },
            ],
            events: [
              {
                name: 'contactConnected',
                description: 'A contact has connected',
                payload: { kind: 'object', properties: { peerId: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'contactDisconnected',
                description: 'A contact has disconnected',
                payload: { kind: 'object', properties: { peerId: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'contactIntroduced',
                description: 'A new contact was discovered via signaling',
                payload: { kind: 'reference', reference: 'PeerIdentity' },
              },
              {
                name: 'signalingStateChanged',
                description: 'A signaling server changed connection state',
                payload: { kind: 'object', properties: {
                  url: { kind: 'primitive', primitive: 'string' },
                  status: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'introductionReceived',
                description: 'A contact introduction was received from a connected peer',
                payload: { kind: 'object', properties: {
                  fromPeerId: { kind: 'primitive', primitive: 'string' },
                  introducedPeerId: { kind: 'primitive', primitive: 'string' },
                  introducedName: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'networkPeerConnected',
                description: 'A non-contact peer has connected (network mesh participant)',
                payload: { kind: 'object', properties: {
                  peerId: { kind: 'primitive', primitive: 'string' },
                  name: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'networkPeerDisconnected',
                description: 'A non-contact peer has disconnected',
                payload: { kind: 'object', properties: {
                  peerId: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'signalingPeersUpdated',
                description: 'The list of peers on signaling servers has been refreshed',
                payload: { kind: 'object', properties: {} },
              },
              {
                name: 'peerBlocked',
                description: 'A peer has been blocked',
                payload: { kind: 'object', properties: { peerId: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'peerUnblocked',
                description: 'A peer has been unblocked',
                payload: { kind: 'object', properties: { peerId: { kind: 'primitive', primitive: 'string' } } },
              },
              {
                name: 'signalingPolicyChanged',
                description: 'Fixed signaling was turned on or off (payload as getSignalingPolicy)',
                payload: { kind: 'object', properties: {} },
              },
              {
                name: 'peerAdmissionChanged',
                description: 'The admission mode or allowed peers changed (payload as getPeerAdmission)',
                payload: { kind: 'object', properties: {} },
              },
            ],
          },
        tags: ['system', 'peer'],
      },
    });

    // Provisioning pins (a hosted image, an org member's machine): read once.
    const signalingUrls = envList('ABJECTS_SIGNALING_URLS');
    if (isOffline()) {
      // ABJECTS_OFFLINE: pinned to no servers, so every route to signaling
      // (saved list, public default, gossip, contacts, explicit connects) is refused.
      if (signalingUrls.length > 0) log.warn('ABJECTS_OFFLINE is set: ignoring ABJECTS_SIGNALING_URLS');
      log.info('ABJECTS_OFFLINE is set: no signaling connections');
      this.pinnedSignalingUrls = [];
      this.fixedSignaling = true;
    } else if (signalingUrls.length > 0) {
      const valid = signalingUrls.filter(isSignalingUrl);
      for (const bad of signalingUrls.filter(u => !isSignalingUrl(u))) {
        log.warn(`ABJECTS_SIGNALING_URLS: ignoring ${bad} (not a ws:// or wss:// URL)`);
      }
      this.pinnedSignalingUrls = valid;
      this.fixedSignaling = true;
    }
    const pinnedPeers = envList('ABJECTS_ALLOWED_PEERS').map(p => p.toLowerCase());
    for (const bad of pinnedPeers.filter(p => !PEER_ID_PATTERN.test(p))) {
      log.warn(`ABJECTS_ALLOWED_PEERS: ignoring ${bad} (not a peer ID)`);
    }
    this.pinnedPeers = new Set(pinnedPeers.filter(p => PEER_ID_PATTERN.test(p)));
    const admission = (typeof process !== 'undefined' && process.env?.ABJECTS_PEER_ADMISSION) || '';
    if (admission && admission !== 'open' && admission !== 'allowlist') {
      log.warn(`ABJECTS_PEER_ADMISSION: ignoring "${admission}" (use open or allowlist)`);
    }
    this.admissionPinned = admission === 'allowlist';
    if (this.admissionPinned) this.admissionMode = 'allowlist';

    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.on('addContact', async (msg: AbjectMessage) => {
      const { peerId, publicSigningKey, publicExchangeKey, name } = msg.payload as {
        peerId: string; publicSigningKey: string; publicExchangeKey: string; name?: string;
      };
      return this.addContact(peerId, publicSigningKey, publicExchangeKey, name ?? '');
    });

    this.on('removeContact', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.removeContactImpl(peerId);
    });

    this.on('listContacts', async () => {
      return this.listContactsImpl();
    });

    this.on('getContactState', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      const contact = this.contacts.get(peerId);
      return contact?.state ?? 'offline';
    });

    this.on('connectToPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.connectToPeer(peerId);
    });

    this.on('disconnectPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.disconnectPeer(peerId);
    });

    this.on('connectSignaling', async (msg: AbjectMessage) => {
      const { url } = msg.payload as { url: string };
      if (this.pinnedSignalingUrls && !this.pinnedSignalingUrls.includes(url)) return false;
      // User explicitly connecting — clear from removed list and persist
      this.removedSignalingUrls.delete(url);
      this.savedSignalingUrls.add(url);
      await this.persistSignalingUrls();
      await this.persistRemovedSignalingUrls();
      return this.connectSignalingImpl(url);
    });

    this.on('findPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      this.findPeerViaSignaling(peerId);
      return true;
    });

    this.on('getTransport', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      const transport = this.transports.get(peerId);
      return transport ? { connected: transport.isConnected, encrypted: transport.isEncrypted } : null;
    });

    this.on('disconnectSignaling', async (msg: AbjectMessage) => {
      const { url } = msg.payload as { url: string };
      return this.disconnectSignalingImpl(url);
    });

    this.on('getSignalingUrls', async () => {
      return this.getSignalingUrls();
    });

    this.on('addSignalingUrl', async (msg: AbjectMessage) => {
      const { url } = msg.payload as { url: string };
      return this.addSignalingUrl(url);
    });

    this.on('listSignalingServers', async () => {
      return this.listSignalingServersImpl();
    });

    this.on('removeSignalingServer', async (msg: AbjectMessage) => {
      const { url } = msg.payload as { url: string };
      if (this.pinnedSignalingUrls?.includes(url)) return false;
      return this.removeSignalingServer(url);
    });

    this.on('introduceContact', async (msg: AbjectMessage) => {
      const { contactId, toPeerId } = msg.payload as { contactId: string; toPeerId: string };
      return this.introduceContactImpl(contactId, toPeerId);
    });

    this.on('acceptIntroduction', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.acceptIntroductionImpl(peerId);
    });

    this.on('rejectIntroduction', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.rejectIntroductionImpl(peerId);
    });

    this.on('listPendingIntroductions', async () => {
      return Array.from(this.pendingIntroductions.values()).map(i => ({
        peerId: i.peerId,
        name: i.name,
        fromPeerId: i.fromPeerId,
        receivedAt: i.receivedAt,
      }));
    });

    this.on('getMediaPeerConnection', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      const transport = this.transports.get(peerId);
      if (!transport?.isConnected || !this.hasActiveAuthenticatedSession(peerId, transport)) return null;
      const pc = transport.rtcPeerConnection;
      return pc ? { peerConnection: pc } : null;
    });

    this.on('getConnectedPeers', async () => {
      return this.getConnectedPeers();
    });

    this.on('listNetworkPeers', async () => {
      return this.listNetworkPeersImpl();
    });

    this.on('promoteToContact', async (msg: AbjectMessage) => {
      const { peerId, name } = msg.payload as { peerId: string; name?: string };
      return this.promoteToContactImpl(peerId, name);
    });

    this.on('getNetworkPeerCount', async () => {
      return this.networkPeers.size;
    });

    this.on('listSignalingPeers', async () => {
      return this.listSignalingPeersImpl();
    });

    this.on('blockPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.blockPeerImpl(peerId);
    });

    this.on('unblockPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.unblockPeerImpl(peerId);
    });

    this.on('listBlockedPeers', async () => {
      return Array.from(this.blockedPeers);
    });

    this.on('isBlocked', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId: string };
      return this.blockedPeers.has(peerId);
    });

    this.on('getSignalingPolicy', async () => this.signalingPolicy());

    this.on('setFixedSignaling', async (msg: AbjectMessage) => {
      const { fixed } = msg.payload as { fixed?: boolean };
      return this.setFixedSignalingImpl(fixed === true);
    });

    this.on('getPeerAdmission', async () => this.peerAdmission());

    this.on('setPeerAdmission', async (msg: AbjectMessage) => {
      const { mode, peers } = msg.payload as { mode?: string; peers?: unknown };
      return this.setPeerAdmissionImpl(mode, peers);
    });

    this.on('allowPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId?: string };
      return this.allowPeerImpl(peerId);
    });

    this.on('disallowPeer', async (msg: AbjectMessage) => {
      const { peerId } = msg.payload as { peerId?: string };
      return this.disallowPeerImpl(peerId);
    });
  }

  protected override async onInit(): Promise<void> {
    // Require dependencies — PeerRegistry needs both Identity and Storage
    this.identityId = await this.requireDep('Identity');
    this.storageId = await this.requireDep('Storage');

    // Load local identity
    await this.loadLocalIdentity();

    // Load blocked peers from storage
    await this.loadBlockedPeers();

    // Fixed signaling and mesh admission, before any connection is made
    await this.loadNetworkPolicy();

    // Load contacts from storage
    await this.loadContacts();

    // Load persisted gossip peers
    await this.loadGossipPeers();

    // Load removed signaling URLs before reconnecting (prevents gossip re-addition)
    await this.loadRemovedSignalingUrls();

    // Auto-reconnect to saved signaling servers (non-blocking — reconnect runs in background)
    this.loadAndReconnectSignaling().catch(() => {});

    // Start auto-connect for contacts
    this.startAutoConnect();
    this.autoConnectAll();
  }

  protected override async onStop(): Promise<void> {
    // Order matters. Building a transport suspends on resolveIceServers(),
    // which asks the signaling server for ICE credentials, so an offer that
    // arrived just before shutdown resumes a second or two LATER and builds a
    // brand-new PeerConnection. Under the old order that connection appeared
    // after the transport map had been cleared, so nothing was left holding
    // it and nothing closed it: libdatachannel stayed alive and the process
    // never exited, which is what "I closed the app and it kept running"
    // actually was.
    //
    // So: refuse new connections, cut the source of offers, and only then
    // tear down what is left.
    this.stopping = true;
    this.stopAutoConnect();

    for (const [, client] of this.signalingClients) {
      await client.disconnect();
    }
    this.signalingClients.clear();

    // Drain rather than iterate once: a handler suspended mid-connect can
    // still add a transport while these disconnects are awaited. The bound is
    // a backstop; the flag above means the second pass is normally empty.
    this.authenticatedSessions.clear();
    for (let sweep = 0; this.transports.size > 0 && sweep < 5; sweep++) {
      const pending = [...this.transports.values()];
      this.transports.clear();
      for (const transport of pending) {
        try {
          await transport.disconnect();
        } catch { /* it is going away regardless */ }
      }
    }
    this.networkPeers.clear();
  }

  // ==========================================================================
  // Contact Management
  // ==========================================================================

  private async addContact(
    peerId: string,
    publicSigningKey: string,
    publicExchangeKey: string,
    name: string,
  ): Promise<boolean> {
    // Reject adding a blocked peer as contact
    if (this.blockedPeers.has(peerId)) return false;

    // Import the contact's keys into Identity for crypto operations
    if (this.identityId) {
      await this.request(
        createRequest(this.id, this.identityId, 'importContact', {
          peerId, publicSigningKey, publicExchangeKey,
        }),
      );
    }

    // If peer was a gossip peer, migrate their signaling URLs to contact addresses
    const gossipPeer = this.gossipPeers.get(peerId);
    const addresses = gossipPeer ? gossipPeer.signalingUrls.slice() : [];
    if (gossipPeer) {
      this.gossipPeers.delete(peerId);
      this.persistGossipPeers().catch(() => {});
    }

    const contact: PeerContact = {
      identity: { peerId, publicSigningKey, publicExchangeKey, name },
      state: 'offline',
      addresses,
      addedAt: Date.now(),
    };
    this.contacts.set(peerId, contact);

    // If there's already a connected transport for this peer (e.g. they connected
    // to us before we added them as a contact), sync the contact state immediately.
    const existingTransport = this.transports.get(peerId);
    if (existingTransport?.isConnected && this.hasActiveAuthenticatedSession(peerId, existingTransport)) {
      contact.state = 'connected';
      contact.lastSeen = Date.now();
      this.changed('contactConnected', { peerId });
    }

    await this.persistContacts();
    this.autoConnectAll();
    return true;
  }

  private async removeContactImpl(peerId: string): Promise<boolean> {
    // Disconnect if connected
    const transport = this.transports.get(peerId);
    if (transport) {
      await transport.disconnect();
      this.transports.delete(peerId);
    }

    const removed = this.contacts.delete(peerId);
    if (removed) {
      this.manuallyDisconnected.delete(peerId);
      await this.persistContacts();
    }
    return removed;
  }

  private listContactsImpl(): Array<{
    peerId: string; name: string; state: PeerConnectionState;
    addedAt: number; lastSeen?: number;
  }> {
    return Array.from(this.contacts.values()).map(c => ({
      peerId: c.identity.peerId,
      name: c.identity.name,
      state: c.state,
      addedAt: c.addedAt,
      lastSeen: c.lastSeen,
    }));
  }

  // ==========================================================================
  // Connection Management
  // ==========================================================================

  private async connectToPeer(peerId: string): Promise<boolean> {
    // User-initiated connect: remove from manually disconnected
    this.manuallyDisconnected.delete(peerId);

    const contact = this.contacts.get(peerId);
    if (!contact) return false;
    if (!this.admits(peerId)) return false;
    if (this.transports.has(peerId)) return true; // already connected

    precondition(this.localIdentity !== undefined, 'Local identity not loaded');
    precondition(this.localIdentity!.exchangePrivateKey !== undefined, 'Exchange private key not loaded');

    // Try signaling server first, then relay fallback
    let signalingRelay: SignalingRelay | undefined =
      this.getActiveSignalingClient() ?? this.signalingRelayRef;

    // Fallback: try signaling servers from contact's stored addresses
    if (!signalingRelay && contact.addresses.length > 0) {
      for (const addr of contact.addresses) {
        if (this.signalingClients.has(addr) || this.removedSignalingUrls.has(addr)) continue;
        try {
          await this.connectSignalingImpl(addr);
          signalingRelay = this.getActiveSignalingClient();
          if (signalingRelay) break;
        } catch { /* try next */ }
      }
    }

    if (!signalingRelay) {
      log.warn('No signaling server or relay available');
      return false;
    }

    // Track which signaling URL facilitated this connection
    const sigUrl = this.findSignalingUrlForRelay(signalingRelay);
    if (sigUrl) this.transportSignalingUrl.set(peerId, sigUrl);

    this.setContactState(peerId, 'connecting');

    const iceServers = await this.resolveIceServers();
    // Shutdown may have begun while the ICE lookup was in flight; building a
    // PeerConnection now would outlive the teardown that is already sweeping.
    if (this.stopping) return false;

    const transport = new PeerTransport({
      localPeerId: this.localIdentity!.peerId,
      remotePeerId: peerId,
      signalingClient: signalingRelay,
      localPublicSigningKey: this.localIdentity!.publicSigningKey,
      localPublicExchangeKey: this.localIdentity!.publicExchangeKey,
      localExchangePrivateKey: this.localIdentity!.exchangePrivateKey!,
      iceServers,
    });

    this.setupTransportEvents(transport, peerId);
    this.transports.set(peerId, transport);
    this.offerTimestamps.set(peerId, Date.now());

    try {
      await transport.connect('webrtc');
    } catch (err) {
      log.error(`Failed to connect to ${peerId.slice(0, 16)}:`, err);
      this.setContactState(peerId, 'offline');
      this.transports.delete(peerId);
      this.offerTimestamps.delete(peerId);
      return false;
    }

    return true;
  }

  private async disconnectPeer(peerId: string): Promise<boolean> {
    const transport = this.transports.get(peerId);
    if (!transport) return false;

    // Mark as manually disconnected so auto-connect skips it
    this.manuallyDisconnected.add(peerId);

    await transport.disconnect();
    this.transports.delete(peerId);
    this.setContactState(peerId, 'offline');
    return true;
  }

  /**
   * Get the PeerTransport for a connected peer.
   * Used by PeerRouter for routing messages.
   */
  getTransportForPeer(peerId: PeerId): PeerTransport | undefined {
    return this.transports.get(peerId);
  }

  /**
   * Get the local peer ID.
   */
  getLocalPeerId(): PeerId {
    return (this.localIdentity?.peerId ?? '') as PeerId;
  }

  /**
   * Phase 6c: Set the maximum number of network peer connections.
   * Default is 20. With 20 connections per peer, network diameter for
   * 10K peers ≈ log₂₀(10000) ≈ 3.3 hops.
   */
  setMaxNetworkPeers(max: number): void {
    this.maxNetworkPeers = Math.max(1, Math.floor(max));
  }

  getMaxNetworkPeers(): number {
    return this.maxNetworkPeers;
  }

  /**
   * Set a SignalingRelay fallback for when no signaling server is available.
   */
  setSignalingRelay(relay: SignalingRelay): void {
    this.signalingRelayRef = relay;
  }

  /**
   * Get all connected peer IDs.
   */
  getConnectedPeers(): PeerId[] {
    return Array.from(this.transports.entries())
      .filter(([peerId, transport]) =>
        transport.isConnected && this.hasActiveAuthenticatedSession(peerId, transport))
      .map(([peerId]) => peerId);
  }

  // ==========================================================================
  // Signaling
  // ==========================================================================

  /**
   * Get all known signaling server URLs (connected + saved).
   */
  getSignalingUrls(): string[] {
    const urls = new Set<string>(this.signalingClients.keys());
    for (const url of this.savedSignalingUrls) urls.add(url);
    return Array.from(urls);
  }

  /**
   * Add a signaling server URL (from gossip or federation).
   * Persists the URL and attempts connection.
   */
  async addSignalingUrl(url: string): Promise<boolean> {
    if (this.fixedSignaling) return false;
    if (this.removedSignalingUrls.has(url)) return false;
    if (this.savedSignalingUrls.has(url) || this.signalingClients.has(url)) {
      return true; // Already known
    }
    this.savedSignalingUrls.add(url);
    await this.persistSignalingUrls();
    // Best-effort connection
    this.connectSignalingImpl(url).catch(() => {});
    return true;
  }

  /**
   * Add a signaling URL received via gossip (best-effort, no await).
   */
  addSignalingUrlFromGossip(url: string): void {
    if (this.fixedSignaling) return;
    if (this.removedSignalingUrls.has(url)) return;
    if (this.savedSignalingUrls.has(url) || this.signalingClients.has(url)) return;
    this.savedSignalingUrls.add(url);
    this.persistSignalingUrls().catch(() => {});
    this.connectSignalingImpl(url).catch(() => {});
  }

  /** True at most once per URL per 5 minutes — gates repeat disconnect/error logs. */
  private shouldLogSignalingIssue(url: string): boolean {
    const now = Date.now();
    const last = this.signalingIssueLogAt.get(url) ?? 0;
    if (now - last < 300_000) return false;
    this.signalingIssueLogAt.set(url, now);
    return true;
  }

  private async connectSignalingImpl(url: string): Promise<boolean> {
    // onStop disconnects only the clients that exist when it runs. A route
    // still in flight (the boot-time reconnect waiting on Storage, gossip, a
    // contact's address) would otherwise add a persistent client afterwards
    // that retries for the life of the process.
    if (this.stopping) return false;
    if (this.signalingClients.has(url)) return true;
    // The one gate for every route to a server: saved list, gossip, contacts'
    // addresses, the no-signaling fallback, explicit connects.
    if (!this.signalingAllowed(url)) {
      if (this.shouldLogSignalingIssue(url)) log.info(`Not connecting to signaling ${url}: signaling is fixed to the configured servers`);
      return false;
    }

    const client = new SignalingClient();
    client.setPersistent(true);

    client.on({
      onConnect: () => {
        log.info(`Connected to signaling server: ${url}`);
        // Register with the signaling server
        if (this.localIdentity) {
          client.register(
            this.localIdentity.peerId,
            this.localIdentity.publicSigningKey,
            this.localIdentity.publicExchangeKey,
            this.localIdentity.name,
          );
          // Request the list of all registered peers
          client.listPeers(this.localIdentity.peerId);
        }
        // Trigger auto-connect now that we have a signaling server
        this.autoConnectAll();
        this.changed('signalingStateChanged', { url, status: 'connected' });
      },
      onDisconnect: (reason) => {
        if (this.shouldLogSignalingIssue(url)) log.info(`Disconnected from signaling ${url}: ${reason}`);
        this.changed('signalingStateChanged', { url, status: 'disconnected' });
      },
      onPeerFound: (peerId, publicSigningKey, publicExchangeKey, name) => {
        this.handlePeerFound(peerId, publicSigningKey, publicExchangeKey, name);
      },
      onPeerNotFound: (peerId) => {
        log.info(`Peer not found: ${peerId.slice(0, 16)}`);
      },
      onSdpOffer: (fromPeerId, sdp) => {
        this.handleIncomingSdpOffer(fromPeerId, sdp, client).catch(e => {
          log.warn('handleIncomingSdpOffer failed, cleaning up transport:', e instanceof Error ? e.message : e);
          // Remove the broken transport so the next auto-connect cycle starts fresh
          const broken = this.transports.get(fromPeerId);
          if (broken) {
            this.transports.delete(fromPeerId);
            this.offerTimestamps.delete(fromPeerId);
          }
        });
      },
      onSdpAnswer: (fromPeerId, sdp) => {
        const transport = this.transports.get(fromPeerId);
        if (transport) {
          transport.handleSdpAnswer(sdp).catch(e => log.error('handleSdpAnswer failed:', e));
        }
      },
      onIceCandidate: (fromPeerId, candidate) => {
        const transport = this.transports.get(fromPeerId);
        if (transport) {
          transport.handleIceCandidate(candidate).catch(e => log.error('handleIceCandidate failed:', e));
        }
      },
      onPeerList: (peers) => {
        this.signalingPeers.set(url, peers);
        this.changed('signalingPeersUpdated', {});

        // Persist gossip peers with their signaling URLs
        for (const peer of peers) {
          if (peer.peerId === this.localIdentity?.peerId) continue;
          // Phones and UI bridges answer the pairing protocol, not the mesh.
          if (isRemoteUiEndpoint(peer.name)) continue;
          if (this.contacts.has(peer.peerId)) {
            // Update contact addresses with this signaling URL
            const contact = this.contacts.get(peer.peerId)!;
            if (!contact.addresses.includes(url)) {
              contact.addresses.push(url);
              if (contact.addresses.length > 5) contact.addresses.shift();
            }
          } else {
            // Store as gossip peer
            this.updateGossipPeer(peer.peerId, peer.publicSigningKey,
              peer.publicExchangeKey, peer.name, url);
          }
        }

        // Auto-connect to signaling peers for gossip bootstrap
        this.autoConnectSignalingPeers(url, client);
      },
      onError: (error) => {
        // Errors from a down server repeat on every reconnect attempt for
        // the whole session — throttle to one line per URL per 5 minutes.
        if (this.shouldLogSignalingIssue(url)) log.error(`Signaling error (${url}): ${error}`);
      },
    });

    // Always add to signalingClients so it can reconnect in the background
    this.signalingClients.set(url, client);

    try {
      await client.connect(url);
      return true;
    } catch (err) {
      // Connection failures are expected (e.g. local signaling server not running).
      // Persistent reconnect will retry in the background — log without stack trace.
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`Signaling unavailable: ${url} (${msg})`);
      return false;
    }
  }

  private async disconnectSignalingImpl(url: string): Promise<boolean> {
    const client = this.signalingClients.get(url);
    if (!client) return false;

    await client.disconnect();
    this.signalingClients.delete(url);
    return true;
  }

  private async removeSignalingServer(url: string): Promise<boolean> {
    await this.disconnectSignalingImpl(url);
    this.savedSignalingUrls.delete(url);
    this.removedSignalingUrls.add(url);
    await this.persistSignalingUrls();
    await this.persistRemovedSignalingUrls();
    return true;
  }

  private listSignalingServersImpl(): Array<{ url: string; status: string }> {
    return Array.from(this.savedSignalingUrls).map(url => {
      const client = this.signalingClients.get(url);
      return { url, status: client?.connectionState ?? 'disconnected' };
    });
  }

  private findPeerViaSignaling(peerId: string): void {
    for (const [, client] of this.signalingClients) {
      if (client.isConnected) {
        client.findPeer(peerId);
      }
    }
  }

  /**
   * Handle a peer found via signaling — auto-add as contact if not known.
   */
  private handlePeerFound(
    peerId: string,
    publicSigningKey: string,
    publicExchangeKey: string,
    name: string,
  ): void {
    if (!this.contacts.has(peerId)) {
      // Emit event for discovered peer
      this.changed('contactIntroduced', {
        peerId, publicSigningKey, publicExchangeKey, name,
      });
    }
  }

  /**
   * Handle incoming SDP offer — create a PeerTransport for the caller.
   */
  private async handleIncomingSdpOffer(
    fromPeerId: string,
    sdp: RTCSessionDescriptionInit,
    signalingClient: SignalingRelay,
  ): Promise<void> {
    precondition(this.localIdentity !== undefined, 'Local identity not loaded');
    precondition(this.localIdentity!.exchangePrivateKey !== undefined, 'Exchange private key not loaded');

    // Reject inbound offers from blocked peers, and in allowlist mode from
    // anyone not listed. The peer id here is only claimed; onConnect checks
    // it again once the handshake has proved it.
    if (!this.admits(fromPeerId)) {
      log.info(`Rejecting SDP offer from ${fromPeerId.slice(0, 16)}: ${this.blockedPeers.has(fromPeerId) ? 'blocked' : 'not on the allowed list'}`);
      return;
    }

    // Reject network peer connections when at capacity
    if (!this.contacts.has(fromPeerId) && !this.transports.has(fromPeerId)) {
      if (this.networkPeers.size >= this.maxNetworkPeers) {
        log.info(`Rejecting network peer ${fromPeerId.slice(0, 16)}: at capacity (${this.maxNetworkPeers})`);
        return;
      }
    }

    // Mark known contacts as 'connecting' for accurate UI feedback
    this.setContactState(fromPeerId, 'connecting');

    const iceServers = await this.resolveIceServers();
    // Shutdown may have begun while the ICE lookup was in flight; building a
    // PeerConnection now would outlive the teardown that is already sweeping.
    if (this.stopping) return;

    // Auto-accept connections from known contacts
    let transport = this.transports.get(fromPeerId);

    // ICE glare detection: if we already have a transport with a pending local
    // offer, both peers sent offers simultaneously. Use a tiebreaker: the peer
    // with the lexicographically lower peerId keeps their offer (acts as caller).
    if (transport && transport.signalingState === 'have-local-offer') {
      if (this.localIdentity!.peerId < fromPeerId) {
        // We have priority — but our original offer may have been lost (peer wasn't
        // online yet). Since the remote peer is clearly online now (they just sent us
        // an offer), destroy the stale transport and create a fresh one.
        log.info(`ICE glare with ${fromPeerId.slice(0, 16)}: we win tiebreak, re-sending offer`);
        transport.resetForGlare();
        this.transports.delete(fromPeerId);
        this.offerTimestamps.delete(fromPeerId);

        const newTransport = new PeerTransport({
          localPeerId: this.localIdentity!.peerId,
          remotePeerId: fromPeerId,
          signalingClient,
          localPublicSigningKey: this.localIdentity!.publicSigningKey,
          localPublicExchangeKey: this.localIdentity!.publicExchangeKey,
          localExchangePrivateKey: this.localIdentity!.exchangePrivateKey!,
          iceServers,
        });
        this.setupTransportEvents(newTransport, fromPeerId);
        this.transports.set(fromPeerId, newTransport);
        this.offerTimestamps.set(fromPeerId, Date.now());
        newTransport.connect('webrtc').catch((err) => {
          log.error(`Re-offer to ${fromPeerId.slice(0, 16)} failed:`, err);
          this.transports.delete(fromPeerId);
          this.offerTimestamps.delete(fromPeerId);
          this.setContactState(fromPeerId, 'offline');
        });
        return;
      }
      // They have priority — reset PeerConnection and accept their offer.
      // resetForGlare() destroys the PeerConnection without triggering
      // disconnect events, preserving queued ICE candidates from the winner.
      log.info(`ICE glare with ${fromPeerId.slice(0, 16)}: they win tiebreak, accepting remote offer`);
      transport.resetForGlare();
      // handleSdpOffer below will create a fresh PeerConnection
    } else if (transport && transport.signalingState !== 'closed') {
      // Reconnection: a fresh inbound offer means the remote built a brand-new
      // RTCPeerConnection (e.g. a mobile client closed and reopened). Any
      // transport we still hold here is stale — its PeerConnection is in
      // 'stable'/'have-remote-offer' from the prior session, and renegotiating
      // it against the peer's new connection never re-establishes ICE/DTLS, so
      // the DataChannel never opens. Reset it without firing disconnect events
      // so handleSdpOffer below answers with a fresh PeerConnection on the same
      // transport object (preserving its event wiring and map entry).
      log.info(`Reconnect offer from ${fromPeerId.slice(0, 16)} (state=${transport.signalingState}); resetting stale transport`);
      transport.resetForGlare();
    }

    if (!transport) {
      transport = new PeerTransport({
        localPeerId: this.localIdentity!.peerId,
        remotePeerId: fromPeerId,
        signalingClient,
        localPublicSigningKey: this.localIdentity!.publicSigningKey,
        localPublicExchangeKey: this.localIdentity!.publicExchangeKey,
        localExchangePrivateKey: this.localIdentity!.exchangePrivateKey!,
        iceServers,
      });
      this.setupTransportEvents(transport, fromPeerId);
      this.transports.set(fromPeerId, transport);
    }

    // Track signaling URL for this incoming connection
    const incomingSigUrl = this.findSignalingUrlForRelay(signalingClient);
    if (incomingSigUrl) this.transportSignalingUrl.set(fromPeerId, incomingSigUrl);

    await transport.handleSdpOffer(sdp);
  }

  // ==========================================================================
  // Auto-Connect
  // ==========================================================================

  private startAutoConnect(): void {
    if (this.autoConnectTimer) return;
    this.autoConnectTimer = setInterval(() => {
      this.autoConnectAll();
    }, PeerRegistry.AUTO_CONNECT_INTERVAL);
  }

  private stopAutoConnect(): void {
    if (this.autoConnectTimer) {
      clearInterval(this.autoConnectTimer);
      this.autoConnectTimer = undefined;
    }
  }

  /**
   * Try to connect to all offline contacts that haven't been manually disconnected.
   * Silently catches errors — auto-connect is best-effort.
   */
  private autoConnectAll(): void {
    if (!this.localIdentity) return;

    // Clean up stale offers — transports stuck in have-local-offer where the
    // remote peer never responded (e.g. they weren't online when we sent it)
    const now = Date.now();
    for (const [peerId, timestamp] of this.offerTimestamps) {
      if (now - timestamp < PeerRegistry.STALE_OFFER_TIMEOUT) continue;
      const transport = this.transports.get(peerId);
      if (transport && transport.signalingState === 'have-local-offer') {
        log.info(`Cleaning up stale offer to ${peerId.slice(0, 16)} (${Math.round((now - timestamp) / 1000)}s old)`);
        transport.resetForGlare();
        this.transports.delete(peerId);
        this.offerTimestamps.delete(peerId);
        this.setContactState(peerId, 'offline');
      } else {
        // Transport connected or was replaced — timestamp no longer relevant
        this.offerTimestamps.delete(peerId);
      }
    }

    const activeSignaling = this.getActiveSignalingClient();
    const hasSignaling = !!activeSignaling || !!this.signalingRelayRef;

    // If no signaling is available, try connecting to signaling servers
    // where gossip peers or contacts were last seen
    if (!hasSignaling) {
      this.tryAlternativeSignaling();
    }

    // Re-poll signaling for fresh peer lists so we discover peers that
    // (re)registered since our last list-peers request.
    if (activeSignaling && this.localIdentity) {
      activeSignaling.listPeers(this.localIdentity.peerId);
    }

    for (const [peerId, contact] of this.contacts) {
      if (contact.state !== 'offline') continue;
      if (!this.admits(peerId)) continue;
      if (this.manuallyDisconnected.has(peerId)) continue;
      if (this.transports.has(peerId)) continue;

      // Exponential backoff: skip peers whose retry time hasn't arrived yet
      const retryState = this.peerRetryState.get(peerId);
      if (retryState && now < retryState.nextRetryAt) continue;

      this.connectToPeer(peerId).then(connected => {
        if (connected) {
          this.peerRetryState.delete(peerId); // reset on success
        }
      }).catch(() => {
        // Record failure for exponential backoff: 2s, 4s, 8s, 16s, 30s cap
        const prev = this.peerRetryState.get(peerId);
        const failures = (prev?.failures ?? 0) + 1;
        const delay = Math.min(30_000, 2_000 * Math.pow(2, failures - 1));
        this.peerRetryState.set(peerId, { failures, nextRetryAt: Date.now() + delay });
      });
    }
  }

  // ==========================================================================
  // Contact Introductions
  // ==========================================================================

  private async introduceContactImpl(contactId: string, toPeerId: string): Promise<boolean> {
    const contact = this.contacts.get(contactId);
    if (!contact) return false;

    const transport = this.transports.get(toPeerId);
    if (!transport?.isConnected) return false;

    // Send the contact's public identity to the target peer via DataChannel
    const introMsg = createEvent(this.id, PEER_REGISTRY_ID, '_introduction', {
      fromPeerId: this.localIdentity!.peerId,
      peerId: contact.identity.peerId,
      publicSigningKey: contact.identity.publicSigningKey,
      publicExchangeKey: contact.identity.publicExchangeKey,
      name: contact.identity.name,
    });

    await transport.send(introMsg);
    return true;
  }

  /**
   * Handle an introduction message received from a remote peer.
   * Called by the transport event handler when we get an _introduction message.
   */
  handleIntroductionMessage(msg: AbjectMessage): void {
    const { fromPeerId, peerId, publicSigningKey, publicExchangeKey, name } = msg.payload as {
      fromPeerId: string; peerId: string; publicSigningKey: string;
      publicExchangeKey: string; name: string;
    };

    // Don't accept introductions for ourselves or contacts we already have
    if (peerId === this.localIdentity?.peerId) return;
    if (this.contacts.has(peerId)) return;
    if (this.pendingIntroductions.has(peerId)) return;

    this.pendingIntroductions.set(peerId, {
      peerId, publicSigningKey, publicExchangeKey, name,
      fromPeerId, receivedAt: Date.now(),
    });

    this.changed('introductionReceived', {
      fromPeerId,
      introducedPeerId: peerId,
      introducedName: name,
    });
  }

  private async acceptIntroductionImpl(peerId: string): Promise<boolean> {
    const intro = this.pendingIntroductions.get(peerId);
    if (!intro) return false;
    if (this.blockedPeers.has(peerId)) return false;

    this.pendingIntroductions.delete(peerId);
    await this.addContact(
      intro.peerId,
      intro.publicSigningKey,
      intro.publicExchangeKey,
      intro.name,
    );
    return true;
  }

  private rejectIntroductionImpl(peerId: string): boolean {
    return this.pendingIntroductions.delete(peerId);
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  private setupTransportEvents(transport: PeerTransport, peerId: string): void {
    transport.on({
      onConnect: (session) => {
        // Only process if this transport is still the active one for this peer
        // (ICE glare can replace the transport before async events fire).
        if (this.transports.get(peerId) !== transport) return;
        if (!session || session.authenticatedPeerId !== peerId ||
            !Number.isSafeInteger(session.sessionEpoch) || session.sessionEpoch <= 0) {
          log.warn(`rejecting unauthenticated or mismatched session for ${peerId.slice(0, 16)}`);
          void transport.disconnect();
          return;
        }
        // Admission on the proven identity. The list may also have changed
        // while the handshake ran. No session was accepted, so the disconnect
        // handler would skip cleanup: drop the transport here first.
        if (!this.admits(peerId)) {
          log.warn(`refusing ${peerId.slice(0, 16)}: not admitted`);
          this.transports.delete(peerId);
          this.offerTimestamps.delete(peerId);
          this.setContactState(peerId, 'offline');
          void transport.disconnect();
          return;
        }

        // PeerTransport renews and expires the heartbeat lease. PeerRegistry
        // binds its authenticated identity and epoch to the currently active
        // transport so stale callbacks from a replaced session cannot escape.
        const acceptedSession = Object.freeze({
          authenticatedPeerId: session.authenticatedPeerId,
          sessionEpoch: session.sessionEpoch,
        });
        this.authenticatedSessions.set(peerId, acceptedSession);
        this.offerTimestamps.delete(peerId);

        // Record signaling URL on contact or gossip peer
        const sigUrl = this.transportSignalingUrl.get(peerId);
        if (sigUrl) {
          const contact = this.contacts.get(peerId);
          if (contact && !contact.addresses.includes(sigUrl)) {
            contact.addresses.push(sigUrl);
            if (contact.addresses.length > 5) contact.addresses.shift();
            this.persistContacts().catch(() => {});
          }
          this.transportSignalingUrl.delete(peerId);
        }

        if (this.contacts.has(peerId)) {
          this.setContactState(peerId, 'connected');
          this.changed('contactConnected', { peerId });
        } else {
          // This is a network peer (not a contact)
          const name = transport.remotePeerId.slice(0, 12) + '...';
          this.networkPeers.set(peerId, {
            identity: { peerId, publicSigningKey: '', publicExchangeKey: '', name },
            connectedAt: Date.now(),
          });
          this.changed('networkPeerConnected', { peerId, name });

          // Update gossip peer with signaling URL if known
          if (sigUrl) {
            const np = this.networkPeers.get(peerId as any);
            if (np) {
              this.updateGossipPeer(peerId, np.identity.publicSigningKey,
                np.identity.publicExchangeKey, np.identity.name, sigUrl);
            }
          }
        }
        this.peerConnectedHandler?.(peerId, acceptedSession);
      },
      onDisconnect: (_reason, session) => {
        // Only clean up if this transport and authenticated epoch are still
        // active. A late disconnect from a superseded heartbeat lease must not
        // tear down a newer session.
        if (this.transports.get(peerId) !== transport) return;
        const activeSession = this.authenticatedSessions.get(peerId);
        if (session && (!activeSession || !this.sessionsMatch(activeSession, session))) return;
        if (!session && activeSession) return;
        this.authenticatedSessions.delete(peerId);
        this.offerTimestamps.delete(peerId);

        if (this.contacts.has(peerId)) {
          this.setContactState(peerId, 'offline');
        }
        if (this.networkPeers.has(peerId)) {
          this.networkPeers.delete(peerId);
          this.changed('networkPeerDisconnected', { peerId });
        }
        this.transports.delete(peerId);
        this.changed('contactDisconnected', { peerId });

        // Fast reconnect for contacts: attempt after 2s instead of waiting
        // for the next auto-connect cycle (30s)
        if (this.contacts.has(peerId) &&
            !this.manuallyDisconnected.has(peerId) &&
            this.admits(peerId)) {
          setTimeout(() => {
            if (!this.transports.has(peerId) && this.contacts.get(peerId)?.state === 'offline') {
              this.connectToPeer(peerId).catch(() => {});
            }
          }, 2_000);
        }
      },
      onMessage: (message, session) => {
        if (!session || !this.hasActiveAuthenticatedSession(peerId, transport, session)) {
          log.warn(`dropping message outside active authenticated session from ${peerId.slice(0, 16)}`);
          return;
        }
        const activeSession = this.authenticatedSessions.get(peerId)!;

        // Intercept introduction messages before forwarding
        if (message.routing.method === '_introduction' &&
            message.routing.to === PEER_REGISTRY_ID) {
          this.handleIntroductionMessage(message);
          return;
        }

        // Intercept signaling relay messages
        if (message.routing.method === '_signalingRelay' &&
            message.routing.to === PEER_REGISTRY_ID) {
          this.signalingRelayHandler?.(message, peerId, activeSession);
          return;
        }

        // Intercept peer exchange / find gossip messages
        if ((message.routing.method === '_peerExchange' ||
             message.routing.method === '_findPeer' ||
             message.routing.method === '_peerFound') &&
            message.routing.to === PEER_REGISTRY_ID) {
          this.peerDiscoveryHandler?.(message, peerId, activeSession);
          return;
        }

        log.info(`inbound message from ${peerId.slice(0, 16)} to=${message.routing.to.slice(0, 20)} method=${(message.payload as any)?.method ?? '?'}`);
        // Messages from peers are forwarded to the local message bus
        // by the PeerRouter interceptor
        this.events.onMessage?.(message, peerId, activeSession);
      },
      onError: (error) => {
        log.error(`Transport error with ${peerId.slice(0, 16)}:`, error);
      },
    });
  }

  private sessionsMatch(
    left: Readonly<AuthenticatedSessionMetadata>,
    right: AuthenticatedSessionMetadata,
  ): boolean {
    return left.authenticatedPeerId === right.authenticatedPeerId &&
      left.sessionEpoch === right.sessionEpoch;
  }

  private hasActiveAuthenticatedSession(
    peerId: PeerId,
    transport: PeerTransport,
    session?: AuthenticatedSessionMetadata,
  ): boolean {
    if (this.transports.get(peerId) !== transport || !transport.isConnected) return false;
    const activeSession = this.authenticatedSessions.get(peerId);
    if (!activeSession || activeSession.authenticatedPeerId !== peerId) return false;
    return session === undefined || this.sessionsMatch(activeSession, session);
  }

  // Event callback for incoming messages (used by PeerRouter). The trailing
  // metadata keeps existing two-argument consumers source-compatible.
  private events: {
    onMessage?: (
      msg: AbjectMessage,
      fromPeerId: PeerId,
      session?: Readonly<AuthenticatedSessionMetadata>,
    ) => void;
  } = {};

  // Handler callbacks for SignalingRelay and PeerDiscovery objects
  private signalingRelayHandler?: (msg: AbjectMessage, fromPeerId: PeerId, session?: Readonly<AuthenticatedSessionMetadata>) => void;
  private peerDiscoveryHandler?: (msg: AbjectMessage, fromPeerId: PeerId, session?: Readonly<AuthenticatedSessionMetadata>) => void;
  private peerConnectedHandler?: (peerId: string, session?: Readonly<AuthenticatedSessionMetadata>) => void;

  /**
   * Set a handler for messages received from remote peers.
   */
  onRemoteMessage(handler: (
    msg: AbjectMessage,
    fromPeerId: PeerId,
    session?: Readonly<AuthenticatedSessionMetadata>,
  ) => void): void {
    this.events.onMessage = handler;
  }

  /**
   * Set a handler for signaling relay messages received from remote peers.
   */
  onSignalingRelayMessage(handler: (
    msg: AbjectMessage,
    fromPeerId: PeerId,
    session?: Readonly<AuthenticatedSessionMetadata>,
  ) => void): void {
    this.signalingRelayHandler = handler;
  }

  /**
   * Set a handler for peer discovery/gossip messages received from remote peers.
   */
  onPeerDiscoveryMessage(handler: (
    msg: AbjectMessage,
    fromPeerId: PeerId,
    session?: Readonly<AuthenticatedSessionMetadata>,
  ) => void): void {
    this.peerDiscoveryHandler = handler;
  }

  /**
   * Set a direct callback for when any peer connects (contact or network).
   * Bypasses the MessageBus to avoid bootstrap race conditions.
   */
  onPeerConnected(handler: (
    peerId: string,
    session?: Readonly<AuthenticatedSessionMetadata>,
  ) => void): void {
    this.peerConnectedHandler = handler;
  }

  /**
   * Send a raw message to a connected peer via their transport.
   * Used by SignalingRelayObject and PeerDiscoveryObject.
   */
  async sendToPeer(peerId: PeerId, message: AbjectMessage): Promise<boolean> {
    const transport = this.transports.get(peerId);
    if (!transport?.isConnected || !this.hasActiveAuthenticatedSession(peerId, transport)) return false;
    await transport.send(message);
    return true;
  }

  /**
   * Check if we have an active transport to a specific peer.
   */
  hasTransportTo(peerId: PeerId): boolean {
    const transport = this.transports.get(peerId);
    return !!transport?.isConnected && this.hasActiveAuthenticatedSession(peerId, transport);
  }

  /**
   * Initiate a WebRTC connection to a peer using a specific signaling relay.
   * Used by SignalingRelayObject for peer-relayed connections.
   */
  async connectToPeerViaRelay(peerId: string, relay: SignalingRelay): Promise<boolean> {
    if (!this.admits(peerId)) return false;
    if (this.transports.has(peerId)) return true; // already connected

    precondition(this.localIdentity !== undefined, 'Local identity not loaded');
    precondition(this.localIdentity!.exchangePrivateKey !== undefined, 'Exchange private key not loaded');

    // Reject if at network peer capacity (for non-contacts)
    if (!this.contacts.has(peerId) && this.networkPeers.size >= this.maxNetworkPeers) {
      return false;
    }

    const iceServers = await this.resolveIceServers();
    // Shutdown may have begun while the ICE lookup was in flight; building a
    // PeerConnection now would outlive the teardown that is already sweeping.
    if (this.stopping) return false;

    const transport = new PeerTransport({
      localPeerId: this.localIdentity!.peerId,
      remotePeerId: peerId,
      signalingClient: relay,
      localPublicSigningKey: this.localIdentity!.publicSigningKey,
      localPublicExchangeKey: this.localIdentity!.publicExchangeKey,
      localExchangePrivateKey: this.localIdentity!.exchangePrivateKey!,
      iceServers,
    });

    this.setupTransportEvents(transport, peerId);
    this.transports.set(peerId, transport);
    this.offerTimestamps.set(peerId, Date.now());

    try {
      await transport.connect('webrtc');
    } catch (err) {
      log.error(`Failed to connect via relay to ${peerId.slice(0, 16)}:`, err);
      this.transports.delete(peerId);
      this.offerTimestamps.delete(peerId);
      return false;
    }

    return true;
  }

  private autoConnectSignalingPeers(url: string, client: SignalingClient): void {
    const peers = this.signalingPeers.get(url);
    if (!peers) return;
    const myPeerId = this.localIdentity?.peerId;
    if (!myPeerId) return;

    for (const peer of peers) {
      if (peer.peerId === myPeerId) continue;
      // A remote UI client or UI bridge never answers a mesh offer; dialing
      // one only builds a PeerConnection and a relay allocation that time out.
      if (isRemoteUiEndpoint(peer.name)) continue;
      if (!this.admits(peer.peerId)) continue;
      if (this.contacts.has(peer.peerId)) continue;
      if (this.transports.has(peer.peerId)) continue;
      this.connectToPeerViaRelay(peer.peerId, client).catch(() => {});
    }
  }

  private setContactState(peerId: string, state: PeerConnectionState): void {
    const contact = this.contacts.get(peerId);
    if (contact) {
      contact.state = state;
      if (state === 'connected') {
        contact.lastSeen = Date.now();
      }
    }
  }

  private getActiveSignalingClient(): SignalingClient | undefined {
    for (const [, client] of this.signalingClients) {
      if (client.isConnected) return client;
    }
    return undefined;
  }

  /**
   * Fetch ICE servers (STUN + TURN relay credentials) from an active
   * signaling server, cached for ~10 minutes. TURN lets peer DataChannels
   * form across symmetric NAT / CGNAT where direct hole-punching fails.
   * Returns undefined when no signaling client is connected, in which case
   * PeerTransport falls back to its built-in STUN default.
   */
  private async resolveIceServers(): Promise<RTCIceServer[] | undefined> {
    const TEN_MIN = 10 * 60 * 1000;
    if (this.cachedIceServers && Date.now() - this.cachedIceServersAt < TEN_MIN) {
      return this.cachedIceServers;
    }
    const client = this.getActiveSignalingClient();
    if (!client) return this.cachedIceServers;
    try {
      const servers = await client.requestIceServers();
      if (servers.length > 0) {
        this.cachedIceServers = servers;
        this.cachedIceServersAt = Date.now();
      }
    } catch { /* keep prior cache / fall back to default STUN */ }
    return this.cachedIceServers;
  }

  private async loadLocalIdentity(): Promise<void> {
    if (!this.identityId) return;

    try {
      const identity = await this.request<PeerIdentity>(
        createRequest(this.id, this.identityId, 'exportPublicKeys', {}),
      );
      // We also need the private exchange key for ECDH — import it
      // The IdentityObject handles crypto internally, but PeerTransport needs the raw key
      // for direct ECDH derivation. We'll derive it via IdentityObject.
      this.localIdentity = {
        ...identity,
        // The exchange private key is managed by IdentityObject;
        // PeerTransport will need it for session key derivation.
        // For now, generate a per-session ephemeral key and use the Identity object for persistent crypto.
      };

      // Generate ephemeral ECDH keys for PeerTransport sessions
      const ephemeral = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits', 'deriveKey'],
      );

      // Export and use the ephemeral keys for transport
      const pubJwk = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
      this.localIdentity.publicExchangeKey = JSON.stringify(pubJwk);
      this.localIdentity.exchangePrivateKey = ephemeral.privateKey;
    } catch (err) {
      log.error('Failed to load local identity:', err);
    }
  }


  // ==========================================================================
  // Network Peers
  // ==========================================================================

  private listSignalingPeersImpl(): Array<{ peerId: string; name: string; publicSigningKey: string; publicExchangeKey: string; serverUrl: string }> {
    const myPeerId = this.localIdentity?.peerId;
    const contactIds = new Set(this.contacts.keys());
    const result: Array<{ peerId: string; name: string; publicSigningKey: string; publicExchangeKey: string; serverUrl: string }> = [];
    for (const [serverUrl, peers] of this.signalingPeers) {
      for (const p of peers) {
        if (p.peerId === myPeerId) continue;
        if (this.blockedPeers.has(p.peerId)) continue;
        if (contactIds.has(p.peerId)) continue;
        if (this.transports.has(p.peerId)) continue;
        result.push({ peerId: p.peerId, name: p.name, publicSigningKey: p.publicSigningKey, publicExchangeKey: p.publicExchangeKey, serverUrl });
      }
    }
    return result;
  }

  private listNetworkPeersImpl(): Array<{ peerId: string; name: string; connectedAt: number }> {
    return Array.from(this.networkPeers.values()).map(np => ({
      peerId: np.identity.peerId,
      name: np.identity.name,
      connectedAt: np.connectedAt,
    }));
  }

  private async promoteToContactImpl(peerId: string, name?: string): Promise<boolean> {
    const networkPeer = this.networkPeers.get(peerId);
    if (!networkPeer) return false;

    // Move from network peers to contacts
    this.networkPeers.delete(peerId);
    await this.addContact(
      networkPeer.identity.peerId,
      networkPeer.identity.publicSigningKey,
      networkPeer.identity.publicExchangeKey,
      name ?? networkPeer.identity.name,
    );
    return true;
  }

  // ==========================================================================
  // Fixed signaling and mesh admission
  // ==========================================================================

  /** The servers signaling may use while fixed: the pinned ones, else the saved list. */
  private allowedSignalingUrls(): string[] {
    return this.pinnedSignalingUrls ? [...this.pinnedSignalingUrls] : Array.from(this.savedSignalingUrls);
  }

  private signalingAllowed(url: string): boolean {
    return !this.fixedSignaling || this.allowedSignalingUrls().includes(url);
  }

  private signalingPolicy(): { fixed: boolean; pinned: boolean; urls: string[] } {
    return { fixed: this.fixedSignaling, pinned: !!this.pinnedSignalingUrls, urls: this.allowedSignalingUrls() };
  }

  private async setFixedSignalingImpl(fixed: boolean): Promise<{ success: boolean; error?: string }> {
    if (!fixed && this.pinnedSignalingUrls) {
      return { success: false, error: `Signaling servers are fixed by ${isOffline() ? 'ABJECTS_OFFLINE' : 'ABJECTS_SIGNALING_URLS'}` };
    }
    this.fixedSignaling = fixed;
    await this.persistNetworkPolicy();
    if (fixed) {
      for (const url of Array.from(this.signalingClients.keys())) {
        if (!this.signalingAllowed(url)) await this.disconnectSignalingImpl(url);
      }
    }
    this.changed('signalingPolicyChanged', this.signalingPolicy());
    return { success: true };
  }

  /** Whether a connection with `peerId` may exist: never a blocked peer, and
   *  in allowlist mode only a listed or pinned one. */
  private admits(peerId: string): boolean {
    if (this.blockedPeers.has(peerId)) return false;
    return this.admissionMode === 'open' || this.allowedPeers.has(peerId) || this.pinnedPeers.has(peerId);
  }

  private peerAdmission(): { mode: PeerAdmissionMode; peers: string[]; pinnedPeers: string[]; pinned: boolean } {
    return {
      mode: this.admissionMode,
      peers: Array.from(this.allowedPeers),
      pinnedPeers: Array.from(this.pinnedPeers),
      pinned: this.admissionPinned,
    };
  }

  private async setPeerAdmissionImpl(mode: unknown, peers: unknown): Promise<{ success: boolean; error?: string }> {
    if (mode !== undefined && mode !== 'open' && mode !== 'allowlist') {
      return { success: false, error: `Unknown admission mode "${String(mode)}" (use open or allowlist)` };
    }
    if (mode === 'open' && this.admissionPinned) {
      return { success: false, error: 'Admission is fixed to allowlist by ABJECTS_PEER_ADMISSION' };
    }
    let next: Set<PeerId> | undefined;
    if (peers !== undefined) {
      if (!Array.isArray(peers)) return { success: false, error: 'peers must be a list of peer IDs' };
      const ids = peers.map(p => (typeof p === 'string' ? p.trim().toLowerCase() : ''));
      const bad = ids.find(p => !PEER_ID_PATTERN.test(p));
      if (bad !== undefined) return { success: false, error: `Not a peer ID: ${bad || '(empty)'}` };
      next = new Set(ids);
    }
    if (next) this.allowedPeers = next;
    if (mode) this.admissionMode = mode;
    await this.admissionChanged();
    return { success: true };
  }

  private async allowPeerImpl(peerId: unknown): Promise<{ success: boolean; error?: string }> {
    const id = typeof peerId === 'string' ? peerId.trim().toLowerCase() : '';
    if (!PEER_ID_PATTERN.test(id)) return { success: false, error: `Not a peer ID: ${id || '(empty)'}` };
    if (!this.allowedPeers.has(id)) {
      this.allowedPeers.add(id);
      await this.admissionChanged();
    }
    return { success: true };
  }

  private async disallowPeerImpl(peerId: unknown): Promise<{ success: boolean; error?: string }> {
    const id = typeof peerId === 'string' ? peerId.trim().toLowerCase() : '';
    if (this.pinnedPeers.has(id)) return { success: false, error: 'This peer is allowed by ABJECTS_ALLOWED_PEERS' };
    if (this.allowedPeers.delete(id)) await this.admissionChanged();
    return { success: true };
  }

  /** Persist, drop connections that are no longer admitted, and announce. */
  private async admissionChanged(): Promise<void> {
    await this.persistNetworkPolicy();
    for (const [peerId, transport] of Array.from(this.transports)) {
      if (this.admits(peerId)) continue;
      log.info(`Disconnecting ${peerId.slice(0, 16)}: no longer admitted`);
      // The disconnect handler clears this peer's maps and announces it, so
      // PeerRouter drops its routes; a transport still mid-handshake has no
      // accepted session for that handler to match, so clear it here too.
      try { await transport.disconnect(); } catch { /* closing regardless */ }
      if (this.transports.get(peerId) === transport) {
        this.transports.delete(peerId);
        this.offerTimestamps.delete(peerId);
        this.networkPeers.delete(peerId);
        this.setContactState(peerId, 'offline');
      }
    }
    this.changed('peerAdmissionChanged', this.peerAdmission());
  }

  private async loadNetworkPolicy(): Promise<void> {
    if (!this.storageId) return;
    try {
      const stored = await this.request<StoredNetworkPolicy | null>(
        createRequest(this.id, this.storageId, 'get', { key: STORAGE_KEY_NETWORK_POLICY }),
      );
      if (!stored || typeof stored !== 'object') return;
      this.storedPolicy = stored;
      if (!this.pinnedSignalingUrls) this.fixedSignaling = stored.fixedSignaling === true;
      if (!this.admissionPinned && (stored.admissionMode === 'open' || stored.admissionMode === 'allowlist')) {
        this.admissionMode = stored.admissionMode;
      }
      if (Array.isArray(stored.allowedPeers)) {
        this.allowedPeers = new Set(stored.allowedPeers.filter(p => typeof p === 'string' && PEER_ID_PATTERN.test(p)));
      }
    } catch { /* not saved yet */ }
  }

  /** Stores the runtime choices only; environment pins are re-read at boot. */
  private async persistNetworkPolicy(): Promise<void> {
    if (!this.storageId) return;
    const stored: StoredNetworkPolicy = {
      fixedSignaling: this.pinnedSignalingUrls ? this.storedPolicy.fixedSignaling : this.fixedSignaling,
      admissionMode: this.admissionPinned ? this.storedPolicy.admissionMode : this.admissionMode,
      allowedPeers: Array.from(this.allowedPeers),
    };
    this.storedPolicy = stored;
    await this.request(
      createRequest(this.id, this.storageId, 'set', { key: STORAGE_KEY_NETWORK_POLICY, value: stored }),
    );
  }

  // ==========================================================================
  // Block / Unblock
  // ==========================================================================

  private async blockPeerImpl(peerId: string): Promise<boolean> {
    this.blockedPeers.add(peerId);
    await this.persistBlockedPeers();

    // Disconnect transport if connected
    const transport = this.transports.get(peerId);
    if (transport) {
      await transport.disconnect();
      this.transports.delete(peerId);
    }

    // Remove from contacts if present
    if (this.contacts.has(peerId)) {
      this.contacts.delete(peerId);
      this.manuallyDisconnected.delete(peerId);
      await this.persistContacts();
    }

    // Remove from network peers if present
    this.networkPeers.delete(peerId);

    // Remove from pending introductions
    this.pendingIntroductions.delete(peerId);

    this.changed('peerBlocked', { peerId });
    return true;
  }

  private async unblockPeerImpl(peerId: string): Promise<boolean> {
    const removed = this.blockedPeers.delete(peerId);
    if (removed) {
      await this.persistBlockedPeers();
      this.changed('peerUnblocked', { peerId });
    }
    return removed;
  }

  // ==========================================================================
  // Persistence
  // ==========================================================================

  private async loadContacts(): Promise<void> {
    if (!this.storageId) return;

    try {
      const result = await this.request<StoredContact[] | null>(
        createRequest(this.id, this.storageId, 'get', { key: STORAGE_KEY_CONTACTS }),
      );
      if (Array.isArray(result)) {
        for (const stored of result) {
          const contact: PeerContact = {
            identity: {
              peerId: stored.peerId,
              publicSigningKey: stored.publicSigningKey,
              publicExchangeKey: stored.publicExchangeKey,
              name: stored.name,
            },
            state: 'offline',
            addresses: stored.addresses,
            addedAt: stored.addedAt,
            lastSeen: stored.lastSeen,
          };
          this.contacts.set(stored.peerId, contact);

          // Import keys into Identity
          if (this.identityId) {
            this.request(
              createRequest(this.id, this.identityId, 'importContact', {
                peerId: stored.peerId,
                publicSigningKey: stored.publicSigningKey,
                publicExchangeKey: stored.publicExchangeKey,
              }),
            ).catch(() => { /* best-effort */ });
          }
        }
      }
    } catch {
      // No contacts saved yet
    }
  }

  private async persistContacts(): Promise<void> {
    if (!this.storageId) return;

    const stored: StoredContact[] = Array.from(this.contacts.values()).map(c => ({
      peerId: c.identity.peerId,
      publicSigningKey: c.identity.publicSigningKey,
      publicExchangeKey: c.identity.publicExchangeKey,
      name: c.identity.name,
      addresses: c.addresses,
      addedAt: c.addedAt,
      lastSeen: c.lastSeen,
    }));

    await this.request(
      createRequest(this.id, this.storageId, 'set',
        { key: STORAGE_KEY_CONTACTS, value: stored }),
    );
  }

  private async persistSignalingUrls(): Promise<void> {
    if (!this.storageId) return;
    // The pinned list lives in the environment; keep the user's own list.
    if (this.pinnedSignalingUrls) return;

    const urls = Array.from(this.savedSignalingUrls);
    await this.request(
      createRequest(this.id, this.storageId, 'set',
        { key: STORAGE_KEY_SIGNALING_URLS, value: urls }),
    );
  }

  private async persistRemovedSignalingUrls(): Promise<void> {
    if (!this.storageId) return;

    const urls = Array.from(this.removedSignalingUrls);
    await this.request(
      createRequest(this.id, this.storageId, 'set',
        { key: STORAGE_KEY_REMOVED_SIGNALING, value: urls }),
    );
  }

  private async loadRemovedSignalingUrls(): Promise<void> {
    if (!this.storageId) return;

    try {
      const result = await this.request<string[] | null>(
        createRequest(this.id, this.storageId, 'get', { key: STORAGE_KEY_REMOVED_SIGNALING }),
      );
      if (Array.isArray(result)) {
        for (const url of result) {
          this.removedSignalingUrls.add(url);
        }
      }
    } catch { /* not yet saved */ }
  }

  private async loadBlockedPeers(): Promise<void> {
    if (!this.storageId) return;

    try {
      const result = await this.request<string[] | null>(
        createRequest(this.id, this.storageId, 'get', { key: STORAGE_KEY_BLOCKED }),
      );
      if (Array.isArray(result)) {
        for (const peerId of result) {
          this.blockedPeers.add(peerId);
        }
      }
    } catch {
      // No blocked peers saved yet
    }
  }

  private async persistBlockedPeers(): Promise<void> {
    if (!this.storageId) return;

    const peerIds = Array.from(this.blockedPeers);
    await this.request(
      createRequest(this.id, this.storageId, 'set',
        { key: STORAGE_KEY_BLOCKED, value: peerIds }),
    );
  }

  // ==========================================================================
  // Gossip Peer Persistence
  // ==========================================================================

  private updateGossipPeer(peerId: string, publicSigningKey: string,
      publicExchangeKey: string, name: string, signalingUrl: string): void {
    const existing = this.gossipPeers.get(peerId);
    if (existing) {
      if (!existing.signalingUrls.includes(signalingUrl)) {
        existing.signalingUrls.push(signalingUrl);
        if (existing.signalingUrls.length > 5) existing.signalingUrls.shift();
      }
      existing.lastSeen = Date.now();
      existing.name = name;
    } else {
      // Evict oldest if at capacity
      if (this.gossipPeers.size >= MAX_GOSSIP_PEERS) {
        let oldestKey = '';
        let oldestTime = Infinity;
        for (const [k, v] of this.gossipPeers) {
          if (v.lastSeen < oldestTime) { oldestTime = v.lastSeen; oldestKey = k; }
        }
        if (oldestKey) this.gossipPeers.delete(oldestKey);
      }
      this.gossipPeers.set(peerId, {
        peerId, publicSigningKey, publicExchangeKey, name,
        signalingUrls: [signalingUrl], lastSeen: Date.now(),
      });
    }
    this.persistGossipPeers().catch(() => {});
  }

  private async persistGossipPeers(): Promise<void> {
    if (!this.storageId) return;

    const stored = Array.from(this.gossipPeers.values());
    await this.request(
      createRequest(this.id, this.storageId, 'set',
        { key: STORAGE_KEY_GOSSIP_PEERS, value: stored }),
    );
  }

  private async loadGossipPeers(): Promise<void> {
    if (!this.storageId) return;

    try {
      const result = await this.request<StoredGossipPeer[] | null>(
        createRequest(this.id, this.storageId, 'get', { key: STORAGE_KEY_GOSSIP_PEERS }),
      );
      if (Array.isArray(result)) {
        for (const gp of result) {
          // Older builds stored phones and UI bridges as gossip peers.
          if (isRemoteUiEndpoint(gp.name)) continue;
          this.gossipPeers.set(gp.peerId, gp);
        }
      }
    } catch {
      // No gossip peers saved yet
    }
  }

  // ==========================================================================
  // Alternative Signaling Bootstrap
  // ==========================================================================

  private tryAlternativeSignaling(): void {
    // Collect signaling URLs from contacts and gossip peers
    const urlsToTry = new Set<string>();
    for (const contact of this.contacts.values()) {
      for (const addr of contact.addresses) urlsToTry.add(addr);
    }
    for (const gp of this.gossipPeers.values()) {
      for (const addr of gp.signalingUrls) urlsToTry.add(addr);
    }

    for (const url of urlsToTry) {
      // Skip URLs we're already trying (persistent reconnect handles them)
      if (this.signalingClients.has(url)) continue;

      this.connectSignalingImpl(url).catch(() => {});
    }
  }

  private findSignalingUrlForRelay(relay: SignalingRelay): string | undefined {
    for (const [url, client] of this.signalingClients) {
      if (client === relay) return url;
    }
    return undefined;
  }

  private async loadAndReconnectSignaling(): Promise<void> {
    if (!this.storageId) return;

    let urls: string[] = [];
    let hasStoredKey = false;
    if (this.pinnedSignalingUrls) {
      urls = [...this.pinnedSignalingUrls];
      hasStoredKey = true;
    } else try {
      const result = await this.request<string[] | null>(
        createRequest(this.id, this.storageId, 'get', { key: STORAGE_KEY_SIGNALING_URLS }),
      );
      if (Array.isArray(result)) {
        hasStoredKey = true;
        urls = result;
      }
    } catch {
      // No signaling URLs saved yet
    }

    // First run only: no key in storage → use default.
    // An empty array means the user explicitly removed all servers — respect that.
    if (!hasStoredKey) {
      urls = [DEFAULT_SIGNALING_URL];
    }

    // Populate saved set first — ensures URLs are tracked even if connection fails
    for (const url of urls) {
      this.savedSignalingUrls.add(url);
    }
    // Then attempt connections (best effort)
    for (const url of urls) {
      try {
        await this.connectSignalingImpl(url);
      } catch (err) {
        log.warn(`Failed to auto-reconnect to signaling: ${url}`, err);
      }
    }
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    for (const [peerId, session] of this.authenticatedSessions) {
      invariant(session.authenticatedPeerId === peerId,
        `Authenticated session identity must match peer ${peerId}`);
      invariant(this.transports.has(peerId),
        `Authenticated session for ${peerId} must have an active transport`);
      invariant(Number.isSafeInteger(session.sessionEpoch) && session.sessionEpoch > 0,
        `Authenticated session for ${peerId} must have a positive epoch`);
    }
  }

  protected override askPrompt(_question: string): string {
    return super.askPrompt(_question) + `\n\n## PeerRegistry Usage Guide

### Add a contact

  await call(await dep('PeerRegistry'), 'addContact', {
    peerId: 'remote-peer-id',
    publicSigningKey: '...', publicExchangeKey: '...',
    name: 'Alice'
  });

### List contacts

  const contacts = await call(await dep('PeerRegistry'), 'listContacts', {});
  // contacts: [{ peerId, name, state }]

### Connect to a peer

  await call(await dep('PeerRegistry'), 'connectToPeer', { peerId: 'remote-peer-id' });
  // Initiates WebRTC connection via signaling server

### Disconnect a peer

  await call(await dep('PeerRegistry'), 'disconnectPeer', { peerId: 'remote-peer-id' });

### Get contact connection state

  const state = await call(await dep('PeerRegistry'), 'getContactState', { peerId: 'remote-peer-id' });
  // state: 'disconnected' | 'connecting' | 'connected'

### Signaling server management

  await call(await dep('PeerRegistry'), 'connectSignaling', { url: 'ws://localhost:7720' });
  await call(await dep('PeerRegistry'), 'disconnectSignaling', { url: 'ws://localhost:7720' });
  const servers = await call(await dep('PeerRegistry'), 'listSignalingServers', {});
  await call(await dep('PeerRegistry'), 'removeSignalingServer', { url: 'ws://localhost:7720' });

### Find a peer on signaling servers

  const found = await call(await dep('PeerRegistry'), 'findPeer', { peerId: 'remote-peer-id' });

### Events
- contactConnected: { peerId } — a peer's WebRTC connection is established
- contactDisconnected: { peerId } — a peer's WebRTC connection was lost

### IMPORTANT
- The interface ID is 'abjects:peer-registry'.
- connectToPeer requires a signaling server connection and the contact already added.
- WebRTC connections include an identity handshake with AES-256-GCM encryption.`;
  }
}
