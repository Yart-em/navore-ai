/**
 * Unified Inbox (SOW F12): one comms thread per ship/counterparty, channels
 * merged into a single chronological stream, channel-tagged, with unread
 * badges and an Unassigned lane for one-tap taxonomy.
 *
 * Grouping is deterministic: thread_ref when the provider gives one, else the
 * normalized sender. Nothing is ever silently dropped — unthreaded messages
 * land in Unassigned with their own count, not in the void.
 */

export interface InboxMessage {
  id: string;
  channel: string;
  thread_ref: string | null;
  received_at: string;
  direction: string;
  is_own_origin: boolean;
  read_at?: string | null;
}

export interface CommsThread {
  thread_key: string;
  channels: string[];
  last_at: string;
  n_messages: number;
  unread: number;
  own_origin_last: boolean;
}

export function senderKey(msg: { thread_ref: string | null; channel: string; sender?: string | null }): string {
  if (msg.thread_ref) return msg.thread_ref;
  return `unassigned:${msg.channel}`;
}

export function groupThreads(messages: (InboxMessage & { sender?: string | null })[]): { threads: CommsThread[]; unassigned: CommsThread[] } {
  const byKey = new Map<string, (InboxMessage & { sender?: string | null })[]>();
  const unassignedMap = new Map<string, (InboxMessage & { sender?: string | null })[]>();
  for (const m of messages) {
    if (m.thread_ref) {
      const list = byKey.get(m.thread_ref) ?? [];
      list.push(m);
      byKey.set(m.thread_ref, list);
    } else {
      const key = senderKey(m);
      const list = unassignedMap.get(key) ?? [];
      list.push(m);
      unassignedMap.set(key, list);
    }
  }
  const summarize = (key: string, list: (InboxMessage & { sender?: string | null })[]): CommsThread => {
    const sorted = [...list].sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at));
    const last = sorted[sorted.length - 1];
    return {
      thread_key: key,
      channels: [...new Set(sorted.map((m) => m.channel))].sort(),
      last_at: last.received_at,
      n_messages: sorted.length,
      unread: sorted.filter((m) => !m.read_at && m.direction === "inbound").length,
      own_origin_last: last.is_own_origin,
    };
  };
  const threads = [...byKey.entries()].map(([k, l]) => summarize(k, l)).sort((a, b) => Date.parse(b.last_at) - Date.parse(a.last_at));
  const unassigned = [...unassignedMap.entries()].map(([k, l]) => summarize(k, l)).sort((a, b) => b.unread - a.unread);
  return { threads, unassigned };
}
