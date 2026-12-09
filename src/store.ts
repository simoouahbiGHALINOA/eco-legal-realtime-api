export const REALTIME_LIMITS = {
  matters: 5_000,
  retainedEvents: 1_000,
  subscribers: 100,
  sseBufferBytes: 64 * 1024,
  bodyBytes: 16 * 1024,
  idLength: 80,
  titleLength: 200,
} as const;

export type MatterStatus = "open" | "pending" | "closed";
export type Matter = {
  id: string;
  title: string;
  status: MatterStatus;
  updatedAt: string;
};
export type MatterEvent = {
  cursor: number;
  type: "matter.created" | "matter.status_changed";
  occurredAt: string;
  matter: Matter;
  previousStatus?: MatterStatus;
};

export class RealtimeMatterStore {
  private readonly matters = new Map<string, Matter>();
  private readonly retainedEvents: MatterEvent[] = [];
  private sequence = 0;
  readonly limits: { matters: number; retainedEvents: number; subscribers: number; sseBufferBytes: number };

  constructor(limits: Partial<typeof REALTIME_LIMITS> = {}) {
    this.limits = {
      matters: limits.matters ?? REALTIME_LIMITS.matters,
      retainedEvents: limits.retainedEvents ?? REALTIME_LIMITS.retainedEvents,
      subscribers: limits.subscribers ?? REALTIME_LIMITS.subscribers,
      sseBufferBytes: limits.sseBufferBytes ?? REALTIME_LIMITS.sseBufferBytes,
    };
  }

  get cursor(): number {
    return this.sequence;
  }

  get subscriberLimit(): number {
    return this.limits.subscribers;
  }

  listMatters(): Matter[] {
    return [...this.matters.values()];
  }

  getMatter(id: string): Matter | undefined {
    return this.matters.get(id);
  }

  createMatter(input: Omit<Matter, "updatedAt">): { matter?: Matter; event?: MatterEvent; error?: "duplicate" | "limit" } {
    if (this.matters.has(input.id)) return { error: "duplicate" };
    if (this.matters.size >= this.limits.matters) return { error: "limit" };
    const matter = { ...input, updatedAt: new Date().toISOString() };
    this.matters.set(matter.id, matter);
    return { matter, event: this.recordEvent("matter.created", matter) };
  }

  changeStatus(id: string, status: MatterStatus): { matter?: Matter; event?: MatterEvent; error?: "missing" } {
    const current = this.matters.get(id);
    if (!current) return { error: "missing" };
    if (current.status === status) return { matter: current };
    const matter = { ...current, status, updatedAt: new Date().toISOString() };
    this.matters.set(id, matter);
    return { matter, event: this.recordEvent("matter.status_changed", matter, current.status) };
  }

  eventsAfter(cursor: number): MatterEvent[] {
    return this.retainedEvents.filter((event) => event.cursor > cursor);
  }

  get earliestCursor(): number {
    return this.retainedEvents[0]?.cursor ?? this.sequence + 1;
  }

  isCursorExpired(cursor: number): boolean {
    return cursor < this.earliestCursor - 1;
  }

  private recordEvent(type: MatterEvent["type"], matter: Matter, previousStatus?: MatterStatus): MatterEvent {
    const event: MatterEvent = {
      cursor: ++this.sequence,
      type,
      occurredAt: new Date().toISOString(),
      matter,
      ...(previousStatus === undefined ? {} : { previousStatus }),
    };
    this.retainedEvents.push(event);
    if (this.retainedEvents.length > this.limits.retainedEvents) this.retainedEvents.shift();
    return event;
  }
}
