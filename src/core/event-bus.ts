export interface UiEvent {
  type: "logs_changed" | "approvals_changed" | "sessions_changed" | "message";
  payload?: Record<string, unknown>;
  at: string;
}

type Listener = (event: UiEvent) => void;

export class EventBus {
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: Omit<UiEvent, "at">): void {
    const withMeta: UiEvent = {
      ...event,
      at: new Date().toISOString()
    };

    for (const listener of this.listeners) {
      try {
        listener(withMeta);
      } catch (error) {
        console.error("event_bus_listener_failed", error);
      }
    }
  }
}
