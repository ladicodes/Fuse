/**
 * Injectable time source. All expiry decisions (challenges, sessions, API keys) use the
 * application clock so they are deterministic under test. See docs/DECISIONS.md D-010.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** Test clock that only moves when told to. */
export class ManualClock implements Clock {
  private current: number;

  public constructor(start: Date = new Date()) {
    this.current = start.getTime();
  }

  public now(): Date {
    return new Date(this.current);
  }

  public advanceSeconds(seconds: number): void {
    this.current += seconds * 1000;
  }

  public set(date: Date): void {
    this.current = date.getTime();
  }
}
